#!/usr/bin/env node
// Post-parse coverage check for a GBF book file.
//
// Usage:
//   node scripts/check-reachability.js <path-to-book.json>
//
// Walks the book starting at section 1, follows every "turn to N"
// instruction it can find, and reports any section a player would
// never visit during real play. Sections fall into three categories:
//
//   "stranded"          — nothing in the book points to this section
//                         (a parser miss; the smoking gun)
//   "stranded-behind"   — something points to it, but only from another
//                         stranded section (fix the upstream ones first)
//   "player-typed-only" — only reached when the player types a number
//                         (key-sum puzzle, lock combination) — not a
//                         defect on its own; flagged for confirmation
//
// Reads:
//   sections[*].choices[*].target
//   sections[*].events[*] — any field, at any nesting depth, in
//                            {target, win_to, flee_to, lose_to, end_to,
//                            success_to, failure_to, default_to,
//                            target_section, fallback, goto,
//                            navigate_to, to_section, return_to}
//                            (so stat_test outcomes, combat interrupts,
//                            route_by_flag routes and roll_dice results
//                            are all followed)
//   `results` maps whose values are bare section ids (input_text)
//   Lua `script_code` containing `navigate_to = <id>` (number or quoted)
//   input_number events with `from_inventory_category` — modelled
//   against `items_catalog` entries in that category to compute the
//   set of player-typed-only destinations.
//   rules.navigation_transforms (Rule 51) — every edge whose target
//   matches a transform also gets an edge to the rewritten target,
//   since the gating flag may or may not be set when the player
//   arrives.
//
// Section ids may be numeric ("161") or text ("161_goblin",
// "333_decide"): the codex's subroutine, pause-and-decide and stop-over
// patterns all use text ids, and they are followed like any other.
// A navigation value only counts as an edge when a section with that
// id exists; values pointing at a missing section are listed under
// DANGLING (a warning — it does not change the exit code).
//
// Prints a layman-friendly report; exits 1 if there are any stranded
// or stranded-behind sections, 0 otherwise. The script-execution gate
// and schema check live in validate-book.js; this script ONLY answers
// "can the player actually reach every section?"
'use strict';
const fs = require('fs');
const path = require('path');

const NAV_KEYS = new Set(['target', 'win_to', 'flee_to', 'lose_to', 'end_to', 'success_to', 'failure_to', 'default_to', 'target_section', 'goto', 'navigate_to', 'to_section', 'return_to', 'fallback']);
// A navigation value that LOOKS like a section id: a number, or a string made
// of word characters ("161", "161_goblin"). Sentinels such as "computed" and
// modifier targets such as "player.attack" share the `target` key; they are
// told apart by whether a section with that id actually exists.
const ID_SHAPE = /^[A-Za-z0-9_]+$/;
const NON_SECTION_SENTINELS = new Set(['computed', 'null', 'none', 'player', 'enemy']);

// Order section ids for display: by leading number, then alphabetically, so
// "86", "86_decide", "86_fight", "87" list together.
function byId(a, b) {
  const na = parseInt(a, 10), nb = parseInt(b, 10);
  if (!Number.isNaN(na) && !Number.isNaN(nb) && na !== nb) return na - nb;
  if (Number.isNaN(na) !== Number.isNaN(nb)) return Number.isNaN(na) ? 1 : -1;
  return String(a).localeCompare(String(b));
}

function loadBook(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { console.error(`${path.basename(p)}: ${e.message}`); process.exit(2); }
}

function harvest(srcId, node, ctx) {
  if (node == null) return;
  if (Array.isArray(node)) { for (const x of node) harvest(srcId, x, ctx); return; }
  if (typeof node !== 'object') return;
  if (node.type === 'input_number' || node.type === 'input_text') ctx.inputSections.add(srcId);
  for (const [k, v] of Object.entries(node)) {
    if (NAV_KEYS.has(k)) addRef(srcId, v, ctx, /^\d+$/.test(String(v)));
    if (k === 'script_code' && typeof v === 'string') {
      // navigate_to = 136   |   navigate_to = "86_decide"   |   navigate_to = '86_decide'
      for (const m of v.matchAll(/navigate_to\s*=\s*(?:(\d+)\b|["']([A-Za-z0-9_]+)["'])/g)) addRef(srcId, m[1] || m[2], ctx, true);
    }
    if (k === 'results' && v && typeof v === 'object' && !Array.isArray(v)) {
      // input_text-style results map straight to a section id; roll_dice-style
      // results are objects carrying `target`, which the recursion below finds.
      for (const r of Object.values(v)) if (typeof r === 'number' || typeof r === 'string') addRef(srcId, r, ctx, /^\d+$/.test(String(r)));
    }
    harvest(srcId, v, ctx);
  }
}

// Record srcId -> value as an edge when a section with that id exists. When it
// does not, record it as dangling only if it is unambiguously meant as a
// section reference (`definite`): the `target` key is shared with combat
// modifiers and other non-navigation fields, so a non-numeric miss there is
// not evidence of a broken link.
function addRef(srcId, value, ctx, definite) {
  if (typeof value !== 'number' && typeof value !== 'string') return;
  const id = String(value);
  if (!ID_SHAPE.test(id) || NON_SECTION_SENTINELS.has(id)) return;
  if (ctx.sections[id]) { ctx.edges.get(srcId).add(id); return; }
  if (definite) {
    if (!ctx.dangling.has(id)) ctx.dangling.set(id, new Set());
    ctx.dangling.get(id).add(srcId);
  }
}

// Rule 51: while a transform's flag is set, navigation to a matching target is
// rewritten. Statically the flag may be set or not, so both the printed target
// and the rewritten one are reachable from the same source.
function applyNavigationTransforms(book, ctx) {
  const transforms = (book.rules && book.rules.navigation_transforms) || [];
  if (!Array.isArray(transforms) || !transforms.length) return 0;
  let added = 0;
  for (const [src, outs] of ctx.edges) {
    for (const t of [...outs]) {
      if (!/^\d+$/.test(t)) continue;
      const n = parseInt(t, 10);
      for (const tr of transforms) {
        const mod = tr && tr.match && tr.match.target_mod;
        const off = tr && tr.apply && tr.apply.offset;
        if (!Array.isArray(mod) || mod.length !== 2 || typeof off !== 'number' || !mod[0]) continue;
        if ((((n % mod[0]) + mod[0]) % mod[0]) !== (((mod[1] % mod[0]) + mod[0]) % mod[0])) continue;
        const dst = String(n + off);
        if (ctx.sections[dst] && !outs.has(dst)) { outs.add(dst); added++; }
      }
    }
  }
  return added;
}

function extractKeyNumber(itemId, item) {
  for (const k of ['value', 'number']) {
    const v = item[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  const m = String(itemId).match(/(\d+)$/);
  return m ? parseInt(m[1], 10) : null;
}

function plausibleInputTargets(book, count, category) {
  // For input_number events with from_inventory_category="keys" (or similar
  // numbered-items category), the player chooses `count` items, sums them,
  // and turns to the resulting section. Enumerate every sum that lands on
  // a section that exists.
  const cat = category || 'keys';
  const numbers = [];
  for (const [iid, it] of Object.entries(book.items_catalog || {})) {
    if (!it) continue;
    const inCat = it.inventory_category === cat || it.category === cat;
    if (!inCat && !(cat === 'keys' && iid.toLowerCase().includes('key'))) continue;
    const n = extractKeyNumber(iid, it);
    if (n != null) numbers.push(n);
  }
  const sums = new Set();
  function pick(start, soFar, remaining) {
    if (remaining === 0) {
      const s = soFar.reduce((a, b) => a + b, 0);
      if (book.sections[String(s)]) sums.add(String(s));
      return;
    }
    for (let i = start; i < numbers.length; i++) pick(i + 1, [...soFar, numbers[i]], remaining - 1);
  }
  pick(0, [], count);
  return sums;
}

function main() {
  const bookPath = process.argv[2];
  if (!bookPath) {
    console.error('Usage: node scripts/check-reachability.js <path-to-book.json>');
    process.exit(2);
  }
  const book = loadBook(bookPath);
  const sections = book.sections || {};
  const ids = Object.keys(sections);
  if (!ids.length) { console.error('No sections in book.'); process.exit(2); }

  // 1. Harvest all literal navigation edges.
  const edges = new Map(ids.map(id => [id, new Set()]));
  const inputSections = new Set();
  const dangling = new Map(); // missing section id -> Set of sections that point at it
  const ctx = { sections, edges, inputSections, dangling };
  for (const id of ids) {
    harvest(id, sections[id].choices || [], ctx);
    harvest(id, sections[id].events || [], ctx);
  }
  applyNavigationTransforms(book, ctx);

  // 2. For sections that pause on a player-typed number sourced from
  //    items_catalog (key-sum puzzles), add edges to every plausible
  //    sum. Track which edges are "input-only" so we can report on
  //    them separately.
  const inputOnlyEdges = new Map(); // src -> Set of dst ids
  for (const id of inputSections) {
    const sec = sections[id];
    const inputEvents = (sec.events || []).filter(e => e && (e.type === 'input_number' || e.type === 'input_text'));
    for (const ev of inputEvents) {
      if (ev.from_inventory_category && typeof ev.count === 'number') {
        const sums = plausibleInputTargets(book, ev.count, ev.from_inventory_category);
        if (!inputOnlyEdges.has(id)) inputOnlyEdges.set(id, new Set());
        for (const s of sums) {
          if (!edges.get(id).has(s)) inputOnlyEdges.get(id).add(s);
          edges.get(id).add(s);
        }
      }
    }
  }

  // 3. BFS from §1.
  const start = sections['1'] ? '1' : [...ids].sort(byId)[0];
  const reachable = new Set([start]);
  const reachedViaInputOnly = new Set();
  const queue = [start];
  while (queue.length) {
    const cur = queue.shift();
    const inputOnly = inputOnlyEdges.get(cur) || new Set();
    for (const nxt of edges.get(cur)) {
      if (!reachable.has(nxt)) {
        reachable.add(nxt);
        if (inputOnly.has(nxt) && !(edges.get(cur).has(nxt) && hasLiteralEdge(sections[cur], nxt))) {
          // we reached nxt only via the modelled key-sum edge.
          reachedViaInputOnly.add(nxt);
        }
        queue.push(nxt);
      }
    }
  }

  const unreachable = ids.filter(id => !reachable.has(id)).sort(byId);

  // 4. Classify each unreachable.
  const predecessors = new Map(ids.map(id => [id, []]));
  for (const [src, outs] of edges) for (const t of outs) predecessors.get(t)?.push(src);
  const stranded = [];
  const strandedBehind = [];
  for (const u of unreachable) {
    const ps = predecessors.get(u) || [];
    if (ps.length === 0) stranded.push(u);
    else strandedBehind.push({ id: u, preds: ps });
  }

  // 5. Layman report.
  const W = book.metadata && book.metadata.title ? `"${book.metadata.title}"` : path.basename(bookPath);
  console.log(`Coverage check: ${W}`);
  console.log(`  sections in book:                    ${ids.length}`);
  console.log(`  reachable from §${start} (player can visit): ${reachable.size}`);
  console.log(`  not reachable:                       ${unreachable.length}`);
  console.log();
  // A section is a victory ending when the book says so: `ending_type`
  // containing "victor", or membership of a top-level / metadata
  // `victory_endings` list. The wording of the text is consulted only for
  // ending sections that carry no `ending_type` at all — death and failure
  // endings routinely contain phrases like "the end of your journey".
  const declaredVictory = new Set();
  for (const list of [book.victory_endings, book.metadata && book.metadata.victory_endings, book.metadata && book.metadata.confidence && book.metadata.confidence.victory_endings]) {
    if (Array.isArray(list)) for (const x of list) if (sections[String(x)]) declaredVictory.add(String(x));
  }
  const victoryIds = ids.filter(id => {
    const sec = sections[id]; if (!sec) return false;
    if (declaredVictory.has(id)) return true;
    const et = typeof sec.ending_type === 'string' ? sec.ending_type : '';
    if (et) return /victor/i.test(et);
    return !!sec.is_ending && /victor|you have won/i.test(sec.text || '');
  }).sort(byId);
  if (victoryIds.length) {
    const blocked = victoryIds.filter(id => !reachable.has(id));
    if (blocked.length) console.log(`  ! victory ending(s) NOT reachable: ${blocked.map(x => '§' + x).join(', ')}`);
    else console.log(`  victory ending(s) reachable: ${victoryIds.map(x => '§' + x).join(', ')}`);
    console.log();
  }

  if (stranded.length) {
    console.log(`STRANDED — ${stranded.length} section${stranded.length === 1 ? '' : 's'} nothing else in the book points to.`);
    console.log(`These are the smoking guns. For each, go to the source text and search for any place that says "turn to <section number>" — whichever section's body text contains that line is one the parse missed a choice from. Add the missing choice and re-run.`);
    console.log(`  ${stranded.map(x => '§' + x).join(', ')}`);
    console.log();
  } else {
    console.log(`STRANDED — none. Every section in the book has at least one other section pointing to it.`);
    console.log();
  }

  if (strandedBehind.length) {
    console.log(`STRANDED-BEHIND — ${strandedBehind.length} section${strandedBehind.length === 1 ? '' : 's'} something points to, but only from another stranded section.`);
    console.log(`These will usually fix themselves once you recover the STRANDED list above — just re-run this script after each fix.`);
    const cap = 12;
    for (const x of strandedBehind.slice(0, cap)) {
      const lostPreds = x.preds.filter(p => !reachable.has(p));
      console.log(`  §${x.id}  (only reached from: ${lostPreds.map(p => '§' + p).join(', ')})`);
    }
    if (strandedBehind.length > cap) console.log(`  (+${strandedBehind.length - cap} more)`);
    console.log();
  }

  // 5a. Typed-number prompts the check cannot model. An input_number event
  //     whose destination is whatever the player types can only be followed
  //     when it declares which numbered items the number is built from.
  const unmodelled = [];
  for (const id of [...inputSections].sort(byId)) {
    if (!reachable.has(id)) continue;
    const evs = [];
    (function find(node) {
      if (node == null || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(find); return; }
      if (node.type === 'input_number') evs.push(node);
      Object.values(node).forEach(find);
    })(sections[id].events || []);
    if (evs.some(ev => (ev.target === 'computed' || ev.target === undefined || ev.target === null) && !(ev.from_inventory_category && typeof ev.count === 'number'))) unmodelled.push(id);
  }
  if (unmodelled.length && unreachable.length) {
    console.log(`TYPED NUMBER NOT MODELLED — ${unmodelled.length} ${unmodelled.length === 1 ? 'section asks' : 'sections ask'} the player to type a section number without saying what it is built from.`);
    console.log(`This check can only follow a typed number when the input_number event declares \`from_inventory_category\` (which numbered items) and \`count\` (how many are added together). Without them, destinations reached only by typing will appear under STRANDED above even though the book may be fine. Add the two fields and re-run.`);
    console.log(`  ${unmodelled.map(x => '§' + x).join(', ')}`);
    console.log();
  }

  // 5b. Dangling references (warning only).
  if (dangling.size) {
    const list = [...dangling.keys()].sort(byId);
    console.log(`DANGLING — ${list.length} navigation target${list.length === 1 ? '' : 's'} pointing at a section that is not in the book.`);
    console.log(`Either the id is mistyped or the destination section was never written. This is a warning and does not affect the result below.`);
    const cap = 12;
    for (const id of list.slice(0, cap)) console.log(`  §${id}  (pointed to from: ${[...dangling.get(id)].sort(byId).map(p => '§' + p).join(', ')})`);
    if (list.length > cap) console.log(`  (+${list.length - cap} more)`);
    console.log();
  }

  // 6. Player-typed-only summary.
  if (reachedViaInputOnly.size) {
    const list = [...reachedViaInputOnly].sort(byId);
    console.log(`PLAYER-TYPED-ONLY — ${list.length} section${list.length === 1 ? '' : 's'} reachable only when the player types a specific number (key-sum puzzle / lock combination).`);
    console.log(`These are NOT defects on their own — the script just can't tell from looking at the book whether the player's typed number will land here. Confirm against the source: if the section is a plausible "right answer" or "specific wrong answer" destination, leave it; if the source says it should ALSO be reached some other way, the parse missed that other way.`);
    console.log(`  ${list.map(x => '§' + x).join(', ')}`);
    console.log();
  }

  // 7. Exit code: 0 only if no STRANDED or STRANDED-BEHIND sections.
  const blockingCount = stranded.length + strandedBehind.length;
  if (blockingCount === 0) {
    console.log(`OK — every section is reachable during play (modulo the player-typed-only set, which is documented above).`);
    process.exit(0);
  } else {
    console.log(`Not yet clean — ${blockingCount} section${blockingCount === 1 ? '' : 's'} still unreachable. Recover the STRANDED list first.`);
    process.exit(1);
  }
}

function hasLiteralEdge(section, dstId) {
  // Does the section have ANY non-input-modelled edge to dstId?
  // (We only need this to decide whether a section was reached
  // through a literal "turn to" or only through the modelled input.)
  const seen = new Set();
  function walk(node) {
    if (node == null || seen.has(node) || typeof node !== 'object') return false;
    seen.add(node);
    if (node.type === 'input_number' || node.type === 'input_text') return false;
    if (Array.isArray(node)) return node.some(walk);
    for (const [k, v] of Object.entries(node)) {
      if (NAV_KEYS.has(k) && String(v) === String(dstId)) return true;
      if (k === 'script_code' && typeof v === 'string' && new RegExp(`navigate_to\\s*=\\s*["']?${dstId}\\b`).test(v)) return true;
      if (walk(v)) return true;
    }
    return false;
  }
  return walk(section.choices || []) || walk(section.events || []);
}

main();
