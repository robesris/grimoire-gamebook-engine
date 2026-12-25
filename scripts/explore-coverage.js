#!/usr/bin/env node
/**
 * Grimoire: The Universal Gamebook Engine — play-coverage explorer
 *
 * Plays a book from a fresh character in every way it can find, using only
 * actions a player can take (no manual_set, no injected items or flags), and
 * reports which sections real play reaches. Where the reachability check
 * (check-reachability.js) asks "does anything point at this section?", this
 * asks "can a player actually get there?" — with the right items, abilities,
 * dice and wounds.
 *
 * It is a search over emulator states, least-explored section first. At every prompt it tries
 * each distinct thing a player could do:
 *   - every open choice; equipping an item when a closed choice asks for one;
 *   - both outcomes of a stat test; every band of a dice roll;
 *   - eating or skipping a meal; accepting or declining a prompt;
 *   - every selection of items (up to a limit); typed numbers a player could
 *     derive from numbered items carried;
 *   - fights played several ways: win cleanly, take a wound then win, drag
 *     the fight out, flee when allowed, lose.
 * Character creation is varied too: every outcome of a roll table, and a
 * small family of ability picks chosen so each ability is taken in some
 * builds and left out of others.
 *
 * States that look the same for everything the book ever tests (section,
 * which choices are open, the items / flags / abilities / stat thresholds
 * that appear in a condition, health to the nearest quarter) are explored
 * once.
 *
 * Usage:
 *   node scripts/explore-coverage.js <book.json> [options]
 *
 * Options:
 *   --out <dir>        Write coverage playbooks (replay.js format) that between
 *                      them visit every section reached, plus coverage.json.
 *   --seconds <n>      Stop exploring after n seconds (default 600).
 *   --max-states <n>   Stop after expanding n states (default 400000).
 *   --per-section <n>  Keep at most n distinct states per section for each
 *                      character build (default 60).
 *   --patience <n>     Give a pass up after n states with no new section
 *                      (default 12000).
 *   --exhaustive       Keep exploring after every section has been reached (finds
 *                      more dead ends and emulator errors; much slower).
 *   --quiet            Print only the summary.
 *
 * Exit codes:
 *   0 — every section was reached by play
 *   1 — some sections were not reached, or play ran into an emulator error
 *   2 — usage error
 *
 * What a result means. "Reached" is proof: the playbook that gets there is
 * written out and can be replayed. "Not reached" is NOT proof that a section
 * is unreachable — the search is bounded and merges similar states — but the
 * report lists what leads to each such section and on what condition, which
 * is usually enough to tell a search limit from a book or encoding error.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const emu = require(path.join(__dirname, '..', 'cli-emulator', 'play.js'));

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const o = { book: null, out: null, seconds: 600, maxStates: 400000, perSection: 60, patience: 12000, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') o.out = argv[++i];
    else if (a === '--seconds') o.seconds = Number(argv[++i]);
    else if (a === '--max-states') o.maxStates = Number(argv[++i]);
    else if (a === '--per-section') o.perSection = Number(argv[++i]);
    else if (a === '--patience') o.patience = Number(argv[++i]);
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--exhaustive') o.exhaustive = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (!o.book) o.book = a;
    else o.bad = a;
  }
  return o;
}

// ---------------------------------------------------------------------------
// What does the book ever test? (so that states differing only in things it
// never tests can be merged)
// ---------------------------------------------------------------------------
const CONDITION_TYPES = new Set(['has_item', 'has_flag', 'has_ability', 'has_talent', 'stat_gte', 'stat_lte',
  'has_equipped_item', 'has_equipped_in_slot', 'has_equipped_with_property', 'is_equipped', 'not', 'and', 'or',
  'test_failed', 'test_succeeded', 'section_had_no_combat', 'section_had_no_endurance_loss',
  'combat_round_count_gte', 'combat_round_count_lte']);
const COMBAT_ONLY_KEYS = new Set(['combat_modifiers', 'damage_interactions', 'damage_caps', 'intrinsic_modifiers',
  'standing_modifiers', 'intrinsic_damage_interactions', 'intrinsic_damage_caps']);

function surveyBook(book) {
  const rel = { items: new Set(), flags: new Set(), abilities: new Set(), talents: new Set(), thresholds: {}, equipTested: false, testedStats: {} };
  const addThreshold = (stat, v) => { if (typeof v === 'number') (rel.thresholds[stat] = rel.thresholds[stat] || new Set()).add(v); };
  const visit = (node, key) => {
    if (node === null || typeof node !== 'object') return;
    if (COMBAT_ONLY_KEYS.has(key)) return;
    if (Array.isArray(node)) { for (const x of node) visit(x, key); return; }
    if (typeof node.type === 'string' && CONDITION_TYPES.has(node.type)) {
      if (node.item) rel.items.add(String(node.item));
      if (node.flag) rel.flags.add(String(node.flag));
      if (node.ability) rel.abilities.add(String(node.ability));
      if (node.talent) rel.talents.add(String(node.talent));
      if (node.type === 'stat_gte') { addThreshold(node.stat, node.value); }
      if (node.type === 'stat_lte') { addThreshold(node.stat, node.value + 1); }
      if (/equipped/.test(node.type)) rel.equipTested = true;
    }
    if (node.type === 'stat_test' && node.stat) {
      // A test against a stat: remember the highest total its dice can show,
      // so a character whose stat is at or above that (cannot fail) is kept
      // apart from one who can.
      const v = diceVariants(node.dice || '2d6'); const top = v[v.length - 1].reduce((a, b) => a + Number(b), 0);
      rel.testedStats[node.stat] = Math.max(rel.testedStats[node.stat] || 0, top);
    }
    if (node.type === 'route_by_flag') for (const r of (node.routes || [])) { if (r && r.flag) rel.flags.add(r.flag); if (r && r.not_flag) rel.flags.add(r.not_flag); }
    if (node.type === 'choose_items' && node.on_success_set_flag) rel.flags.add(node.on_success_set_flag);
    for (const [k, v] of Object.entries(node)) visit(v, k);
  };
  visit(book.sections, 'sections');
  visit((book.character_creation || {}).steps, 'steps');
  // Scripts read inventory and flags by name; anything they quote counts.
  const scripts = [];
  const grab = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(grab); return; }
    if (typeof node.script_code === 'string') scripts.push(node.script_code);
    Object.values(node).forEach(grab);
  };
  grab(book.sections);
  const scriptText = scripts.join('\n');
  const usesInventory = /\binventory\b/.test(scriptText);
  const usesFlags = /\bflags\b/.test(scriptText);
  for (const [id, def] of Object.entries(book.items_catalog || {})) {
    if (def && def.number !== undefined && def.number !== null) rel.items.add(id);               // typed-number keys
    if (def && def.consume && def.consume.satisfies_eat_meal) rel.items.add(id);
    if (usesInventory && (scriptText.includes(`'${id}'`) || scriptText.includes(`"${id}"`))) rel.items.add(id);
    if (usesInventory && def && def.type && new RegExp(`['"]${String(def.type).replace(/[^\w]/g, '.')}['"]`).test(scriptText)) rel.items.add(id);
  }
  rel.scriptFlagNames = usesFlags ? (name) => scriptText.includes(`'${name}'`) || scriptText.includes(`"${name}"`) : () => false;
  // Sections within a few steps upstream of a choice that tests the health
  // stat: fights there are also played "take wounds first".
  rel.bleedSections = new Set();
  const h = (book.rules || {}).health_stat;
  if (h && rel.thresholds[h]) {
    const tests = (node) => { let hit = false; const w = (n) => { if (!n || typeof n !== 'object' || hit) return; if ((n.type === 'stat_gte' || n.type === 'stat_lte') && n.stat === h) { hit = true; return; } Object.values(n).forEach(w); }; w(node); return hit; };
    const nav = new Set(['target', 'win_to', 'flee_to', 'end_to', 'success_to', 'failure_to', 'fallback']);
    const outs = (sec) => { const t = new Set(); const w = (n) => { if (!n || typeof n !== 'object') return; for (const [k, v] of Object.entries(n)) { if (nav.has(k) && (typeof v === 'number' || typeof v === 'string')) t.add(String(v)); else w(v); } }; w(sec.events); w(sec.choices); return t; };
    const rev = {};
    for (const [id, sec] of Object.entries(book.sections)) for (const t of outs(sec)) (rev[t] = rev[t] || []).push(id);
    let frontier = Object.entries(book.sections).filter(([, sec]) => tests(sec.choices) || tests(sec.events)).map(([id]) => id);
    for (let d = 0; d < 4; d++) { const next = []; for (const id of frontier) { if (rel.bleedSections.has(id)) continue; rel.bleedSections.add(id); next.push(...(rev[id] || [])); } frontier = next; }
  }
  rel.sortedThresholds = {};
  for (const [s, set] of Object.entries(rel.thresholds)) rel.sortedThresholds[s] = [...set].sort((a, b) => a - b);
  return rel;
}

// ---------------------------------------------------------------------------
// Emulator helpers
// ---------------------------------------------------------------------------
const clone = (s) => JSON.parse(JSON.stringify(s));

// Every die in a search must be one the search chose, or the playbooks it
// writes would not replay. Math.random is replaced with a seeded generator
// that also counts its calls: a non-zero count after an action means the
// emulator rolled dice nobody provided (a section script calling roll()),
// and the action is redone with those dice forced (see scriptRollVariants).
const random = { calls: 0, seed: 0x2F6E2B1 };
Math.random = () => {
  random.calls++;
  random.seed = (random.seed + 0x6D2B79F5) >>> 0;
  let t = random.seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

function apply(state, book, action, args) {
  try {
    emu.applyAction(state, book, action, args || []);
  } catch (e) {
    state.pause = { type: 'error', message: 'THROW ' + ((e && e.message) || e) };
  }
  if (Array.isArray(state.log) && state.log.length) state.log = [];
  return state;
}
const healthStat = (book) => (book.rules && book.rules.health_stat) || null;
const hp = (st, book) => { const h = healthStat(book); return h ? (st.stats[h] || 0) : 1; };
const foeHealth = (st) => ((st.combat && st.combat.enemies) || []).reduce((t, e) => t + Math.max(0, e.currentHealth || 0), 0);
const valueOf = (st, name) => name === 'provisions' ? st.provisions : name === 'gold' ? st.gold : name === 'meals' ? st.meals : (st.stats[name] || 0);

function signature(st, book, rel) {
  const p = st.pause || { type: 'none' };
  const parts = [st.currentSection, p.type, p.step_index ?? '', (st.eventQueue || []).length];
  if (p.type === 'section') {
    parts.push(emu.getAvailableActions(st, book).filter(a => a.name === 'choose_section').map(a => a.available ? '1' : '0').join(''));
  }
  parts.push((st.inventory || []).filter(i => rel.items.has(i)).sort().join(','));
  parts.push((st.flags || []).filter(f => rel.flags.has(f) || rel.scriptFlagNames(f)).sort().join(','));
  parts.push((st.abilities || []).filter(a => rel.abilities.has(a)).sort().join(','));
  parts.push((st.talents || []).filter(a => rel.talents.has(a)).sort().join(','));
  for (const [stat, ts] of Object.entries(rel.sortedThresholds)) { const v = valueOf(st, stat); parts.push(ts.filter(t => v >= t).length); }
  for (const [stat, top] of Object.entries(rel.testedStats)) parts.push(valueOf(st, stat) >= top ? 'sure' : 'unsure');
  const h = healthStat(book);
  if (h) { const init = (st.initialStats || {})[h] || 1; const v = st.stats[h] || 0; parts.push(v <= 0 ? 'dead' : Math.min(3, Math.floor((v / init) * 4))); if (rel.sortedThresholds[h]) parts.push('of' + init); }
  if (String(p.type).startsWith('character_creation_')) for (const stat of new Set([...Object.keys(rel.sortedThresholds), ...Object.keys(rel.testedStats)])) parts.push(stat + '=' + valueOf(st, stat));
  if (rel.equipTested) parts.push(Object.entries(st.equipment || {}).sort().map(e => e.join('=')).join(','));
  parts.push(st.activeCombat ? 'paused:' + st.activeCombat.enemy_ref + ':' + st.activeCombat.currentHealth : '');
  parts.push((st.returnStack || []).join('>'));
  parts.push(st.provisions > 0 ? 'food' : '');
  if (p.type === 'combat' || p.type === 'combat_choice') {
    const c = st.combat || {};
    parts.push(['fight', c.round, c.awaitingPostRound ? 'post' : '', (c.enemies || []).map(e => e.currentHealth).join('/'), st.stats[h] || 0].join(':'));
  }
  return parts.join('|');
}

// ---------------------------------------------------------------------------
// Dice
// ---------------------------------------------------------------------------
function diceVariants(formula) {
  // One complete roll per distinct total the formula can give (capped).
  const f = String(formula || '2d6');
  if (/^R10/.test(f)) return Array.from({ length: 10 }, (_, v) => [String(v)]);
  const m = /(\d+)d(\d+)/.exec(f);
  if (!m) return [['1'], ['6']];
  const n = Number(m[1]); const sides = Number(m[2]);
  const out = [];
  for (let total = n; total <= n * sides; total++) {
    const dice = Array(n).fill(1); let left = total - n;
    for (let i = 0; i < n && left > 0; i++) { const add = Math.min(sides - 1, left); dice[i] += add; left -= add; }
    out.push(dice.map(String));
  }
  if (out.length <= 14) return out;
  const step = Math.ceil(out.length / 12);
  return out.filter((_, i) => i % step === 0 || i === out.length - 1);
}

// The dice that section scripts roll, read from their code. Returns one
// forced group per distinct total of the largest roll any script makes
// (for R10: the ten numbers).
function scriptRollValues(book) {
  let count = 1; let found = 0; let r10 = false;
  const walk = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node.script_code === 'string') {
      for (const m of node.script_code.matchAll(/roll\(\s*['"]([^'"]+)['"]/g)) {
        if (/^R10/.test(m[1])) { r10 = true; continue; }
        const d = /(\d+)d(\d+)/.exec(m[1]);
        if (d) { count = Math.max(count, Number(d[1])); found = Math.max(found, Number(d[2])); }
      }
    }
    Object.values(node).forEach(walk);
  };
  walk(book.sections);
  if (r10 && !found) return Array.from({ length: 10 }, (_, v) => String(v));
  return diceVariants(`${count}d${found || 6}`).map(d => d.join(','));
}

// Redo an action whose scripts rolled dice nobody provided. The search does
// not know how many rolls a script makes or what it does with them, so it
// feeds forced rolls one at a time: try every value for the first roll; a
// value after which the script still rolls is a prefix to extend (three
// representatives are kept per level: lowest, middle, highest), a value
// after which it does not is an outcome. Each distinct outcome is returned
// with exactly the dice that produce it, so the route replays.
function scriptRollVariants(parent, book, list, values, sigOf) {
  const out = [];
  const outcomes = new Set();
  let prefixes = [[]];
  for (let depth = 0; depth < 6 && prefixes.length; depth++) {
    const next = [];
    for (const prefix of prefixes) {
      const longer = [];
      for (const v of values) {
        const seq = [...prefix, v];
        const st = clone(parent);
        apply(st, book, 'queue_script_rolls', seq);
        random.calls = 0;
        for (const [name, ...args] of list) apply(st, book, name, args);
        if (random.calls > 0) { longer.push(seq); continue; }
        if ((st.forcedScriptRolls || []).length > 0) continue;      // more dice than the scripts drew: not a clean route
        const key = sigOf(st);
        if (outcomes.has(key)) continue;
        outcomes.add(key);
        out.push({ st, actions: [['queue_script_rolls', ...seq], ...list] });
      }
      if (longer.length) next.push(...new Set([longer[0], longer[Math.floor(longer.length / 2)], longer[longer.length - 1]]));
    }
    prefixes = next;
  }
  return out;
}

function combatRollOptions(book) {
  const cs = (typeof book.rules.combat_system === 'object' && book.rules.combat_system) || book.rules.combat_rules_detail || {};
  const script = String(cs.round_script || '');
  if (/R10/.test(script) || (book.metadata && book.metadata.dice_type === 'R10')) return Array.from({ length: 10 }, (_, v) => [String(v)]);
  const m = /roll\(\s*['"](\d+)d(\d+)/.exec(script);
  const n = m ? Number(m[1]) : 2; const sides = m ? Number(m[2]) : 6;
  const g = (v) => Array(n).fill(v).join(',');
  const hi = g(sides); const lo = g(1); const mid = g(Math.ceil(sides / 2));
  return [[hi, lo, hi, lo], [lo, hi, lo, hi], [mid, mid, mid, mid], [hi, hi, hi, hi], [lo, lo, lo, lo]];
}

// ---------------------------------------------------------------------------
// Fights, played several ways. Each policy plays whole rounds until the
// emulator is no longer waiting on the fight, and returns where that left us.
// ---------------------------------------------------------------------------
// Score every roll once, on copies, at the point the fight is first seen.
// Within one fight the odds do not change from round to round, so the same
// ranking is reused for every later round; running the round script for all
// rolls in all rounds of all policies is what makes a search like this slow.
function scoreRolls(st, book, rollOptions) {
  const scored = [];
  for (const o of rollOptions) {
    const t = apply(clone(st), book, 'attack', o);
    if (!t.pause || t.pause.type === 'error') continue;
    const over = !(t.pause.type === 'combat' || t.pause.type === 'combat_choice');
    const dead = hp(t, book) <= 0;
    scored.push({ o, dFoe: foeHealth(st) - (over && !dead ? 0 : foeHealth(t)), dMe: hp(st, book) - hp(t, book), over, dead });
  }
  return scored;
}

// A fight plan has two parts: how many wounds to take first, and how to play
// the rest.
//   wounds: 'none' | 'light' (one, the smallest) | 'medium' (down to under
//           twice the lowest health value the book tests) | 'heavy' (down to
//           under that value) — never a killing wound
//   pace:   'win' (best dice) | 'stall' (least damage to the enemy, to run
//           into a round limit) | 'flee' (stall until fleeing is allowed) |
//           'lose' (worst dice throughout)
function playFight(start, book, plan, rollOptions, rel) {
  const st = clone(start);
  const actions = [];
  const act = (name, args) => { actions.push([name, ...(args || [])]); apply(st, book, name, args); };
  const pick = (list, key) => list.slice().sort(key)[0];
  const h = healthStat(book);
  const floor = h && rel.sortedThresholds[h] ? rel.sortedThresholds[h][0] : 0;
  const woundTarget = plan.wounds === 'heavy' ? floor : plan.wounds === 'medium' ? floor * 2 : null;
  let scored = null; let best = null; let slow = null; let worst = null;
  let wounds = 0;
  for (let round = 0; round < 80; round++) {
    const p = st.pause;
    if (!p || (p.type !== 'combat' && p.type !== 'combat_choice')) break;
    if (p.type === 'combat_choice') { act(plan.pace === 'lose' ? 'decline' : 'accept'); continue; }
    const names = emu.getAvailableActions(st, book).map(a => a.name);
    if (names.includes('skip_post_round')) { act('skip_post_round'); continue; }
    if (plan.pace === 'flee' && names.includes('flee')) { act('flee'); break; }
    if (!names.includes('attack')) break;
    if (!scored) {
      scored = scoreRolls(st, book, rollOptions);
      if (!scored.length) break;
      const alive = scored.filter(s => !s.dead);
      const pool = alive.length ? alive : scored;
      best = pick(pool, (a, b) => ((b.dFoe - b.dMe) - (a.dFoe - a.dMe)) || (a.dMe - b.dMe));
      slow = pick(pool, (a, b) => (a.dFoe - b.dFoe) || (a.dMe - b.dMe));
      worst = pick(scored, (a, b) => (b.dMe - a.dMe) || (a.dFoe - b.dFoe));
    }
    const me = hp(st, book);
    // Dragging a fight out. With a known round limit, take the least damage
    // each round that still leaves the enemy standing for the rounds that
    // remain; without one, just do the enemy as little damage as possible.
    const c0 = st.combat || {};
    const limit = c0.endAfterRounds ?? c0.winAfterRounds ?? (c0.interruptAfterRounds && c0.interruptAfterRounds.count) ?? (plan.pace === 'flee' ? c0.fleeAvailableAfterRound : null);
    const stallChoice = () => {
      if (limit == null) return me > slow.dMe * 2 ? slow : best;
      const left = limit - (c0.round || 0);                         // rounds still to play, this one included
      const foe = foeHealth(st);
      const ok = scored.filter(x => !x.dead && !x.over && me - x.dMe > 0 && (left <= 1 || foe - x.dFoe > (left - 1) * Math.max(0, slow.dFoe)));
      return ok.length ? pick(ok, (x, y) => (x.dMe - y.dMe) || (x.dFoe - y.dFoe)) : (me > slow.dMe * 2 ? slow : best);
    };
    const rest = () => ((plan.pace === 'stall' && round < 16) || (plan.pace === 'flee' && round < 10)) ? stallChoice() : best;
    let choice;
    if (plan.pace === 'lose') choice = worst;
    else {
      // Wounds that do not kill and do not end the fight, lightest first.
      const takeable = scored.filter(x => x.dMe > 0 && me - x.dMe > 0 && !x.over).sort((x, y) => (x.dMe - y.dMe) || (x.dFoe - y.dFoe));
      const wantWound = takeable.length && ((plan.wounds === 'light' && wounds === 0) || (woundTarget !== null && me >= woundTarget));
      if (wantWound) {
        // Light: the smallest wound. Medium / heavy: the largest that still
        // leaves the character above zero, so the target is reached within
        // a short, round-limited fight.
        choice = plan.wounds === 'light' ? takeable[0] : takeable[takeable.length - 1];
        wounds++;
      } else choice = rest();
    }
    act('attack', choice.o);
  }
  return { st, actions };
}

// Which ways of playing this fight could lead somewhere different? Winning
// cleanly always; the others only where the book can tell the difference.
function fightPolicies(st, book, rel) {
  const c = st.combat || {};
  const id = String(st.currentSection);
  const sec = book.sections[id] || {};
  const here = JSON.stringify([sec.choices || [], sec.events || []]);
  const woundsMatter = /section_had_no_endurance_loss/.test(here) || rel.bleedSections.has(id);
  const healthTested = rel.bleedSections.has(id);
  const roundsMatter = c.endAfterRounds != null || c.winAfterRounds != null || !!c.interruptAfterRounds || c.fleeAvailableAfterRound != null || /combat_round_count/.test(here);
  const plans = [{ wounds: 'none', pace: 'win' }];
  const paces = ['win'];
  if (roundsMatter) { plans.push({ wounds: 'none', pace: 'stall' }); paces.push('stall'); }
  if (c.fleeTo != null) { plans.push({ wounds: 'none', pace: 'flee' }); paces.push('flee'); }
  for (const pace of paces) {
    if (woundsMatter) plans.push({ wounds: 'light', pace });
    if (healthTested) { plans.push({ wounds: 'medium', pace }); plans.push({ wounds: 'heavy', pace }); }
  }
  if (c.interruptAfterPlayerWounds) plans.push({ wounds: 'none', pace: 'lose' });
  return plans;
}

// ---------------------------------------------------------------------------
// Everything a player could do at this prompt. Each entry is a list of
// actions (usually one) to apply in order.
// ---------------------------------------------------------------------------
function combinations(pool, n, limit) {
  const out = [];
  const rec = (start, chosen) => {
    if (out.length >= limit) return;
    if (chosen.length === n) { out.push(chosen.slice()); return; }
    for (let i = start; i < pool.length; i++) { chosen.push(pool[i]); rec(i + 1, chosen); chosen.pop(); }
  };
  rec(0, []);
  return out;
}

function abilityBuilds(defs, count, relevantNames) {
  // A small family of picks in which every ability the book tests is taken in
  // some builds and left out of others.
  const names = defs.map(d => d.name);
  const byName = Object.fromEntries(defs.map(d => [d.name, d]));
  const clashes = (a, b) => ((byName[a].exclusive_with || []).includes(b) || (byName[b].exclusive_with || []).includes(a));
  const take = (order) => { const picks = []; for (const n of order) { if (picks.length >= count) break; if (picks.some(p => clashes(p, n))) continue; picks.push(n); } return picks; };
  const relevantFirst = [...names.filter(n => relevantNames.has(n)), ...names.filter(n => !relevantNames.has(n))];
  const builds = new Map();
  const add = (picks) => { if (picks.length === count) builds.set(picks.slice().sort().join('|'), picks); };
  for (const shift of [0, 1, 2, 3, 5, 7]) {
    const rot = relevantFirst.slice(shift % relevantFirst.length).concat(relevantFirst.slice(0, shift % relevantFirst.length));
    const first = take(rot);
    add(first);
    add(take([...rot.filter(n => !first.includes(n)), ...first]));
  }
  if (builds.size === 0) add(take(names));
  return [...builds.values()];
}

function candidates(st, book, rel, ctx) {
  const p = st.pause;
  if (!p) return [];
  const one = (name, ...args) => [[name, ...args.map(String)]];
  switch (p.type) {
    case 'frontmatter': return [one('skip_frontmatter')];
    case 'character_creation_roll':
    case 'character_creation_roll_resource': {
      // Best roll: this is about coverage, not difficulty. Where the book
      // tests this stat's value ("if your ENDURANCE is 9 or less"), the
      // worst roll is tried as well, since a weak character is how a player
      // usually ends up on the low side of such a test.
      const v = diceVariants(p.formula);
      const main = ctx.character === 'weak' ? v[0] : ctx.character === 'average' ? v[Math.floor((v.length - 1) / 2)] : v[v.length - 1];
      const out = [[['provide_roll', ...main]]];
      const name = p.stat || p.resource;
      if (name && (rel.sortedThresholds[name] || rel.testedStats[name]) && v.length > 1) out.push([['provide_roll', ...v[0]]]);
      return out;
    }
    case 'character_creation_roll_table': {
      const step = book.character_creation.steps[p.step_index] || {};
      const seen = new Set(); const out = [];
      for (const dice of diceVariants(p.formula)) {
        const t = apply(clone(st), book, 'provide_roll', dice);
        const s = signature(t, book, rel) + '|' + JSON.stringify(t.stats);
        if (seen.has(s)) continue; seen.add(s);
        out.push([['provide_roll', ...dice]]);
      }
      return out.length ? out : [[['provide_roll', ...diceVariants(step.formula || p.formula)[0]]]];
    }
    case 'character_creation_choose_one': return (p.options || []).map(o => [['choose', ...String(o).split(' ')]]);
    case 'character_creation_choose_abilities': {
      const defs = ((book.rules.abilities || {}).available) || [];
      return abilityBuilds(defs, p.count, rel.abilities).map(b => [['choose_abilities', ...b]]);
    }
    case 'character_creation_choose_talents': {
      const defs = ((book.rules.talents || {}).available) || [];
      return abilityBuilds(defs, p.count, rel.talents).map(b => [['choose_talents', ...b]]);
    }
    case 'character_creation_distribute': {
      const fill = (specs) => { let left = p.total_points - specs.reduce((a, s) => a + s.min, 0); const alloc = {}; for (const s of specs) { const add = Math.min(left, s.max - s.min); alloc[s.name] = s.min + add; left -= add; } return alloc; };
      const a = fill(p.stats); const b = fill(p.stats.slice().reverse());
      const toArgs = (alloc) => p.stats.map(s => `${s.name}=${alloc[s.name]}`);
      const out = [[['distribute', ...toArgs(a)]]];
      if (JSON.stringify(a) !== JSON.stringify(b)) out.push([['distribute', ...toArgs(b)]]);
      return out;
    }
    case 'section': {
      const acts = emu.getAvailableActions(st, book);
      const out = acts.filter(a => a.name === 'choose_section' && a.available).map(a => one('choose_section', a.arg));
      // A closed choice that asks for something to be equipped: try equipping.
      if (rel.equipTested && acts.some(a => a.name === 'choose_section' && !a.available && /equip|wield|silver|weapon/i.test(String(a.reason || '')))) {
        for (const a of acts.filter(x => x.name === 'equip')) out.push(one('equip', a.arg));
      }
      return out;
    }
    case 'stat_test': {
      const v = diceVariants((p.event && p.event.dice) || '2d6');
      return [[['provide_roll', ...v[0]]], [['provide_roll', ...v[v.length - 1]]]];
    }
    case 'roll_dice': return diceVariants((p.event && p.event.dice) || '2d6').map(d => [['provide_roll', ...d]]);
    case 'eat_meal': return emu.getAvailableActions(st, book).filter(a => a.name === 'eat' || a.name === 'skip' || a.name.startsWith('eat_')).map(a => one(a.name));
    case 'prompt_choice': return [one('accept'), one('decline')];
    case 'input_text': {
      const keys = Object.keys((p.event && p.event.results) || {});
      return [...keys.map(k => [['submit_text', ...k.split(' ')]]), one('submit_text', 'xyzzy')];
    }
    case 'input_number': {
      const ev = p.event || {};
      if (ev.target && ev.target !== 'computed') return [one('submit_number', 1)];
      const cat = ev.from_inventory_category;
      const nums = (st.inventory || []).map(i => (book.items_catalog || {})[i]).filter(d => d && typeof d.number === 'number' && (!cat || d.inventory_category === cat)).map(d => d.number);
      const sums = new Set();
      const sizes = ev.count ? [ev.count] : [1, 2, 3];
      for (const n of sizes) for (const combo of combinations(nums, n, 400)) sums.add(combo.reduce((a, b) => a + b, 0));
      const out = [...sums].filter(n => book.sections[String(n)]).map(n => one('submit_number', n));
      if (!out.length) ctx.noNumber.add(String(st.currentSection));
      return out;
    }
    case 'choose_items': {
      const ev = p.event || {};
      let pool;
      if (ev.mode === 'remove') pool = p.eligible || [];
      else {
        const filter = ev.catalog_filter || {}; const exclude = new Set([...(ev.exclude || []), ...(ev.add_automatic || [])]);
        pool = Object.entries(book.items_catalog || {}).filter(([id, def]) => !exclude.has(id) && Object.entries(filter).every(([k, v]) => def[k] === v)).map(([id]) => id);
      }
      const n = Math.min(ev.count || 1, pool.length);
      return combinations(pool, n, 24).map(c => [['select_items', ...c]]);
    }
    case 'combat':
    case 'combat_choice': return 'fight';
    default: return [];
  }
}

// ---------------------------------------------------------------------------
// The search
// ---------------------------------------------------------------------------
function explore(bookPath, opts) {
  const root = emu.initialState(bookPath);
  const book = emu.loadBook(root);
  const rel = surveyBook(book);
  const rollOptions = combatRollOptions(book);
  const scriptValues = scriptRollValues(book);
  let unforced = 0;
  if (!(book.frontmatter && Array.isArray(book.frontmatter.pages) && book.frontmatter.pages.length)) {
    root.frontmatterDone = true;
    emu.startCharacterCreation(root, book);
  }
  root.log = [];

  const all = Object.keys(book.sections);
  const nodes = [{ parent: -1, actions: [] }];       // search tree: parent pointer + the actions that led here
  const witness = new Map();                           // section id -> node index that first visited it
  const seen = new Set([signature(root, book, rel)]);
  const perSection = new Map();
  const endings = new Map();                           // section -> ending type
  const errors = [];
  const stuck = new Map();                             // section -> node index (no open choice, not an ending)
  const ctx = { noNumber: new Set(), character: opts.character || 'strong' };
  let queue = [{ st: root, node: 0 }];
  let next;
  let expanded = 0;
  const started = Date.now();
  let stoppedBy = null;

  let lastGain = 0;
  const credit = (before, after, node) => {
    const sizeBefore = witness.size;
    const was = new Set(before.visitedSections || []);
    for (const id of (after.visitedSections || [])) if (!was.has(id) && !witness.has(String(id))) witness.set(String(id), node);
    if (after.currentSection != null && !witness.has(String(after.currentSection))) witness.set(String(after.currentSection), node);
    if (witness.size > sizeBefore) lastGain = expanded;
  };
  credit({ visitedSections: [] }, root, 0);

  const push = (parentItem, st, actions) => {
    const node = nodes.length;
    nodes.push({ parent: parentItem.node, actions, at: st.currentSection == null ? null : String(st.currentSection) });
    credit(parentItem.st, st, node);
    const p = st.pause;
    if (!p) return;
    if (p.type === 'error') { errors.push({ section: String(st.currentSection), message: p.message, node }); return; }
    if (p.type === 'ending') { if (!endings.has(String(st.currentSection))) endings.set(String(st.currentSection), p.ending_type || 'other'); return; }
    const sig = signature(st, book, rel);
    if (seen.has(sig)) return;
    const key = String(st.currentSection) + '|' + (st.abilities || []).filter(a => rel.abilities.has(a)).sort().join(',') + '|' + (st.talents || []).filter(a => rel.talents.has(a)).sort().join(',');
    const n = perSection.get(key) || 0;
    if (n >= opts.perSection) return;
    seen.add(sig); perSection.set(key, n + 1);
    next.push({ st, node });
  };

  // Work on the least-explored section first: a state at a section nobody has
  // expanded yet is taken before a tenth variation of one that has been. This
  // reaches new ground quickly and leaves variations for whatever time is left.
  const expandedAt = new Map();
  const buckets = [];
  const enqueue = (item) => { const k = Math.min(200, expandedAt.get(String(item.st.currentSection)) || 0); (buckets[k] = buckets[k] || []).push(item); };
  const dequeue = () => { for (let k = 0; k < buckets.length; k++) if (buckets[k] && buckets[k].length) return opts.order === 'fifo' ? buckets[k].shift() : buckets[k].pop(); return null; };
  next = { push: enqueue };
  for (const item of queue) enqueue(item);
  queue = null;
  for (;;) {
    const item = dequeue();
    if (!item) break;
    if (expanded >= opts.maxStates) { stoppedBy = `--max-states ${opts.maxStates}`; break; }
    if ((Date.now() - started) / 1000 > opts.seconds) { stoppedBy = "the time limit"; break; }
    // Once every section has been reached, carry on a little longer (3000
    // states): dead ends and emulator errors are found by expanding states,
    // and a character who reaches a section by another route may be the
    // one who gets stuck there.
    if (!opts.exhaustive && expanded - lastGain > 3000 && witness.size >= all.length && all.every(id => witness.has(id))) { stoppedBy = null; break; }
    if (!opts.exhaustive && expanded - lastGain > opts.patience) { stoppedBy = `no new section in ${opts.patience} states (--patience)`; break; }
    expanded++;
    const key = String(item.st.currentSection);
    expandedAt.set(key, (expandedAt.get(key) || 0) + 1);
    const cands = candidates(item.st, book, rel, ctx);
    if (cands === 'fight') {
      // Results are queued so that the cleanest win is taken up first (the
      // queue is last-in-first-out): when two results look the same to the
      // book, the healthier one should be the one that is kept.
      const tried = new Set(); const results = [];
      for (const policy of fightPolicies(item.st, book, rel)) {
        const r = playFight(item.st, book, policy, rollOptions, rel);
        const k = JSON.stringify(r.actions);
        if (!r.actions.length || tried.has(k)) continue;
        tried.add(k);
        results.push(r);
      }
      for (const r of results.reverse()) push(item, r.st, r.actions);
    } else {
      if (cands.length === 0 && item.st.pause && item.st.pause.type === 'section') {
        const sec = book.sections[key] || {};
        if (!sec.is_ending && !stuck.has(key)) stuck.set(key, item.node);
      }
      for (const list of cands.slice().reverse()) {
        const st = clone(item.st);
        random.calls = 0;
        for (const [name, ...args] of list) apply(st, book, name, args);
        if (random.calls === 0) { push(item, st, list); continue; }
        // A script rolled its own dice. Replace this one unrepeatable result
        // with one result per forced-dice pattern.
        const variants = scriptRollVariants(item.st, book, list, scriptValues, (x) => (x.pause ? x.pause.type + ':' + (x.pause.ending_type || '') : '') + '|' + signature(x, book, rel));
        if (!variants.length) unforced++;
        for (const v of variants) push(item, v.st, v.actions);
      }
    }
    item.st = null;                                     // free the state; the tree keeps the way back
  }
  const complete = all.every(id => witness.has(id));

  return { book, all, nodes, witness, endings, errors, stuck, ctx, expanded, seconds: (Date.now() - started) / 1000, stoppedBy, complete, unforced };
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------
function pathTo(nodes, idx) {
  const chain = [];
  for (let i = idx; i > 0; i = nodes[i].parent) chain.push(nodes[i].actions);
  return chain.reverse().flat();
}
const quote = (a) => /\s/.test(a) ? `"${a}"` : a;
const describeCondition = (c) => !c ? '' : c.type === 'not' ? 'not ' + describeCondition(c.condition)
  : (c.type === 'and' || c.type === 'or') ? '(' + (c.conditions || []).map(describeCondition).join(` ${c.type} `) + ')'
  : c.type + (c.ability || c.item || c.flag || c.stat || c.property || c.talent ? ' ' + (c.ability || c.item || c.flag || c.stat || c.property || c.talent) : '') + (c.value !== undefined ? ' ' + c.value : '');

function incoming(book, id, reached) {
  const out = [];
  const mark = (sid) => (reached.has(sid) ? '' : '(unreached) ') + '§' + sid;
  for (const [sid, s] of Object.entries(book.sections)) {
    for (const ch of (s.choices || [])) if (String(ch.target) === id) out.push(`${mark(sid)} choice${ch.condition ? ' if ' + describeCondition(ch.condition) : ''}`);
    for (const e of (s.events || [])) {
      if (e.type === 'combat') for (const k of ['win_to', 'flee_to', 'end_to']) if (e[k] != null && String(e[k]) === id) out.push(`${mark(sid)} fight ${k}`);
      if (e.type === 'combat') for (const k of ['interrupt_after_rounds', 'interrupt_after_player_wounds', 'interrupt_after_enemy_wounds']) if (e[k] && String(e[k].target) === id) out.push(`${mark(sid)} fight ${k} ${e[k].count}`);
      if (e.type === 'roll_dice') for (const [r, v] of Object.entries(e.results || {})) if (v && String(v.target ?? v) === id) out.push(`${mark(sid)} roll ${e.dice || '2d6'} = ${r}`);
      if (e.type === 'stat_test') for (const k of ['success_to', 'failure_to']) if (e[k] != null && String(e[k]) === id) out.push(`${mark(sid)} test ${k}`);
      if (e.type === 'route_by_flag') { for (const r of (e.routes || [])) if (r && String(r.target) === id) out.push(`${mark(sid)} route if flag ${r.flag || 'not ' + r.not_flag}`); if (e.fallback != null && String(e.fallback) === id) out.push(`${mark(sid)} route fallback`); }
      if (e.type === 'input_number' && e.target === 'computed') out.push(null);
      if (e.type === 'script' && new RegExp(`navigate_to\\s*=\\s*["']?${id}["']?(?![A-Za-z0-9_])`).test(e.script_code || '')) out.push(`${mark(sid)} script`);
    }
  }
  return [...new Set(out.filter(Boolean))];
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.book || opts.bad) {
    console.error('Usage: explore-coverage.js <book.json> [--out <dir>] [--seconds <n>] [--max-states <n>] [--per-section <n>] [--exhaustive] [--quiet]');
    process.exit(2);
  }
  if (!fs.existsSync(opts.book)) { console.error(`Book not found: ${opts.book}`); process.exit(2); }
  const bookPath = path.resolve(opts.book);
  const byId = (a, b) => (parseInt(a, 10) - parseInt(b, 10)) || String(a).localeCompare(String(b));
  const say = (s) => { if (!opts.quiet) console.log(s); };

  // Up to two passes. The second explores in a different order with a larger
  // allowance per section; which similar state gets kept differs between
  // the two, so each can reach sections the other's choices cut off.
  const passes = [];
  const reached = new Set();
  const started = Date.now();
  // Passes 3 and 4 only run if something is still unreached: the same search
  // with an average and then a weak character (character-creation stat rolls
  // at the middle and bottom of their range), since some sections are only
  // reachable by a character who is not at full strength.
  const plans = [{ order: 'lifo', perSection: opts.perSection }, { order: 'fifo', perSection: opts.perSection * 2 },
    { order: 'lifo', perSection: opts.perSection, character: 'average' }, { order: 'lifo', perSection: opts.perSection, character: 'weak' }];
  let all = [];
  for (const plan of plans) {
    const left = opts.seconds - (Date.now() - started) / 1000;
    if (left < 5) break;
    const r = explore(bookPath, Object.assign({}, opts, plan, { seconds: Math.max(5, left * 0.6) }));
    all = r.all;
    const gained = [...r.witness.keys()].filter(id => !reached.has(id));
    gained.forEach(id => reached.add(id));
    passes.push({ r, gained: new Set(gained) });
    if (all.every(id => reached.has(id)) && !opts.exhaustive) break;
  }
  const book = passes[0].r.book;
  const missing = all.filter(id => !reached.has(id)).sort(byId);
  const endings = new Map(); const stuck = new Map(); const errors = []; const noNumber = new Set();
  let expanded = 0; let unforced = 0;
  for (const { r } of passes) {
    for (const [k, v] of r.endings) if (!endings.has(k)) endings.set(k, v);
    for (const [k, v] of r.stuck) if (!stuck.has(k)) stuck.set(k, pathTo(r.nodes, v));
    for (const e of r.errors) errors.push({ section: e.section, message: e.message, actions: pathTo(r.nodes, e.node) });
    for (const k of r.ctx.noNumber) noNumber.add(k);
    expanded += r.expanded; unforced += r.unforced;
  }
  const last = passes[passes.length - 1].r;
  const seconds = (Date.now() - started) / 1000;

  say(`Play coverage — ${path.basename(bookPath)}`);
  say(`  explored ${expanded} states in ${seconds.toFixed(1)} s over ${passes.length} pass(es)` +
    (missing.length === 0 ? ' (stopped: every section reached)' : seconds >= opts.seconds - 6 ? ` (stopped by the time limit, --seconds ${opts.seconds}; raise it to search further)` : last.stoppedBy ? ` (last pass stopped by ${last.stoppedBy})` : ' (nothing left to try within the per-section allowance)'));
  say('');
  if (errors.length) {
    const first = new Map();
    for (const e of errors) if (!first.has(e.section + e.message)) first.set(e.section + e.message, e);
    say(`EMULATOR ERRORS REACHED BY PLAY — ${first.size}:`);
    for (const e of [...first.values()].slice(0, 30)) say(`  §${e.section}: ${String(e.message).slice(0, 160)}`);
    say('');
  }
  if (stuck.size) {
    say(`NO WAY FORWARD — ${stuck.size} section(s) where some character arrives with every choice closed and no ending:`);
    say('  ' + [...stuck.keys()].sort(byId).map(s => '§' + s).join(', '));
    say('');
  }
  if (noNumber.size) {
    say(`TYPED NUMBER WITH NOTHING TO TYPE — at ${[...noNumber].sort(byId).map(s => '§' + s).join(', ')} the book asks for a number and no character found carried numbered items to make one from.`);
    say('');
  }
  if (unforced) {
    say(`UNREPEATABLE DICE — ${unforced} step(s) rolled dice the search could not force (a script rolling in a way its code does not show); routes through them were dropped.`);
    say('');
  }
  if (missing.length) {
    say(`NOT REACHED BY PLAY — ${missing.length} of ${all.length} section(s). What leads to each:`);
    for (const id of missing) {
      const inc = incoming(book, id, reached);
      say(`  §${id} <- ${inc.length ? inc.slice(0, 5).join('; ') + (inc.length > 5 ? `; … (${inc.length - 5} more)` : '') : 'nothing points here (typed number only, or orphaned)'}`);
    }
    say('');
  }

  const result = {
    book: bookPath, sections: all.length, reached: reached.size, not_reached: missing,
    endings: Object.fromEntries(endings), errors: errors.slice(0, 50).map(e => ({ section: e.section, message: e.message, actions: e.actions.map(a => a.map(quote).join(' ')) })),
    stuck: [...stuck].sort((a, b) => byId(a[0], b[0])).map(([section, actions]) => ({ section, actions: actions.map(a => a.map(quote).join(' ')) })),
    states_explored: expanded, seconds, passes: passes.length, playbooks: [],
  };

  // Playbooks: for each pass, a greedy cover of the sections it was first to
  // reach. Each ends with a checkpoint so a replay proves it still arrives.
  if (opts.out) {
    fs.mkdirSync(opts.out, { recursive: true });
    for (const f of fs.readdirSync(opts.out)) if (/^coverage_\d+\.script$/.test(f)) fs.unlinkSync(path.join(opts.out, f));
    let k = 0;
    for (const { r, gained } of passes) {
      const witnessByNode = new Map();
      for (const [sec, n] of r.witness) { if (!gained.has(sec)) continue; if (!witnessByNode.has(n)) witnessByNode.set(n, []); witnessByNode.get(n).push(sec); }
      const todo = new Set(gained);
      const leaves = [...witnessByNode.keys()].sort((a, b) => b - a);
      for (const leaf of leaves) {
        if (!todo.size) break;
        const got = [];
        for (let i = leaf; i >= 0; i = r.nodes[i].parent) { for (const sec of (witnessByNode.get(i) || [])) if (todo.has(sec)) got.push(sec); if (i === 0) break; }
        if (!got.length) continue;
        got.forEach(sec => todo.delete(sec));
        k++;
        const name = `coverage_${String(k).padStart(3, '0')}.script`;
        const lines = [`# book ${bookPath}`, '# stop_on_error', `# covers: ${got.sort(byId).join(' ')}`,
          ...pathTo(r.nodes, leaf).map(a => a.map(quote).join(' ')),
          ...(r.nodes[leaf].at != null ? [`# expect section=${r.nodes[leaf].at}`] : [])];
        fs.writeFileSync(path.join(opts.out, name), lines.join('\n') + '\n');
        result.playbooks.push({ file: name, covers: got, ends_at: r.nodes[leaf].at });
      }
    }
    fs.writeFileSync(path.join(opts.out, 'coverage.json'), JSON.stringify(result, null, 2));
  }

  const kinds = {}; for (const t of endings.values()) kinds[t] = (kinds[t] || 0) + 1;
  console.log(`Sections reached by play: ${reached.size} of ${all.length}` + (missing.length ? `  (${missing.length} not reached)` : ''));
  console.log(`Endings reached: ${endings.size} (${Object.entries(kinds).map(([k2, v]) => `${v} ${k2}`).join(', ') || 'none'})`);
  if (opts.out) console.log(`Playbooks written: ${result.playbooks.length} in ${opts.out}`);
  if (!missing.length && !errors.length) console.log('OK — every section can be reached by play.');
  else console.log(`${missing.length ? 'INCOMPLETE' : 'ERRORS'} — see above. "Not reached" is not proof of unreachable; check what leads to each section.`);
  process.exit(missing.length || errors.length ? 1 : 0);
}

if (require.main === module) main();
module.exports = { explore, surveyBook, diceVariants };
