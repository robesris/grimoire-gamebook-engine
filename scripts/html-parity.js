#!/usr/bin/env node
/**
 * Grimoire: The Universal Gamebook Engine — HTML / CLI parity runner
 *
 * Plays one playbook through BOTH reference emulators and compares them
 * after every step:
 *
 *   1. the CLI emulator (cli-emulator/play.js), exactly as replay.js does;
 *   2. the browser emulator (index.html), loaded unmodified into jsdom and
 *      driven the way a player drives it — by clicking the buttons that are
 *      on the screen.
 *
 * It fails when the browser emulator throws, when it has no control for a
 * step the CLI accepted, or when the two emulators disagree about the game
 * state (section, stats, inventory, equipment, flags, resources, combat,
 * which choices are open, how the game ended).
 *
 * Usage:
 *   node scripts/html-parity.js <playbook.script> [options]
 *   node scripts/html-parity.js <actions.json> --book <book.json> [options]
 *
 *   <playbook.script>  A replay.js playbook (must carry a `# book <path>` line
 *                      unless --book is given).
 *   <actions.json>     A JSON array of {action, args} objects (or of
 *                      [action, ...args] arrays); needs --book.
 *
 * Options:
 *   --book <path>      Book to load (overrides the playbook's `# book` line).
 *   --keep-going       Do not stop at the first disagreement; report each new
 *                      one and carry on while the browser can still follow.
 *   --json <path>      Also write the full result as JSON.
 *   --quiet            Print only the summary.
 *   --verbose          Print every step.
 *
 * Exit codes:
 *   0 — both emulators agreed at every compared step
 *   1 — the browser emulator crashed, could not follow, or disagreed
 *   2 — usage error, or the CLI emulator itself failed on the playbook
 *
 * Dice. Dice a playbook provides (`provide_roll 3 4`, `attack 6,6 1,1`) are
 * fed to the browser through its own forced-roll queue (the one behind the
 * debug panel's "Queue" box). Dice a playbook leaves to chance are drawn from
 * a seeded generator installed as Math.random on both sides and re-seeded
 * before every step, so both emulators see the same numbers as long as they
 * roll in the same order.
 *
 * Limits (see the codex doc's verification section):
 *   - Provide complete dice for each roll (`6,6`, not `6`), with no spare
 *     groups; the CLI consumes provided dice per roll call, the browser
 *     consumes them one die at a time.
 *   - `manual_set` is mirrored through the browser's debug panel where it has
 *     a control (section jump, stat value) and by writing the state directly
 *     otherwise.
 *   - This is jsdom, not a real browser: layout, scrolling, focus and rapid
 *     double-clicks are not exercised.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const INDEX_HTML = path.join(ROOT, 'index.html');

// ---------------------------------------------------------------------------
// Seeded dice
// ---------------------------------------------------------------------------
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const seedFor = (step) => (0x9E3779B9 ^ Math.imul(step + 1, 2654435761)) >>> 0;

// How many dice a formula asks for, and how to draw one of them.
function diceShape(formula) {
  const f = String(formula || '');
  if (/^R10/.test(f)) return { count: 1, draw: (rnd) => Math.floor(rnd() * 10) };
  const m = /(\d+)d(\d+)/.exec(f);
  if (!m) return { count: 0, draw: () => 0 };
  const sides = Number(m[2]);
  return { count: Number(m[1]), draw: (rnd) => Math.floor(rnd() * sides) + 1 };
}

const flattenDice = (args) => args.join(' ').split(/[\s,]+/).filter(Boolean).map(Number);

// ---------------------------------------------------------------------------
// Playbook parsing (same line grammar as cli-emulator/replay.js)
// ---------------------------------------------------------------------------
function parseLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"' && (i === 0 || line[i - 1] !== '\\')) { inQuotes = !inQuotes; continue; }
    if (c === ' ' && !inQuotes) {
      if (current.length > 0) { result.push(current); current = ''; }
      continue;
    }
    current += c;
  }
  if (current.length > 0) result.push(current);
  return result;
}

function loadPlaybook(file, bookOverride) {
  const raw = fs.readFileSync(file, 'utf8');
  const out = { book: bookOverride || null, ignoreEndings: false, steps: [] };
  if (/^\s*\[/.test(raw)) {
    const arr = JSON.parse(raw);
    arr.forEach((entry, i) => {
      const action = Array.isArray(entry) ? entry[0] : entry.action;
      const args = (Array.isArray(entry) ? entry.slice(1) : (entry.args || [])).map(String);
      out.steps.push({ line: i + 1, action: String(action), args });
    });
    return out;
  }
  raw.split(/\r?\n/).forEach((rawLine, i) => {
    const line = rawLine.trim();
    if (line === '') return;
    if (line.startsWith('#')) {
      const directive = line.slice(1).trim();
      const b = directive.match(/^book\s+(.+)$/);
      if (b && !out.book) out.book = b[1].trim();
      if (directive === 'ignore_endings') out.ignoreEndings = true;
      return;
    }
    const parts = parseLine(line);
    out.steps.push({ line: i + 1, action: parts[0], args: parts.slice(1) });
  });
  if (out.book && !path.isAbsolute(out.book) && !fs.existsSync(out.book)) {
    const rel = path.resolve(path.dirname(file), out.book);
    if (fs.existsSync(rel)) out.book = rel;
  }
  return out;
}

// ---------------------------------------------------------------------------
// One comparable picture of the game, built the same way for both emulators
// ---------------------------------------------------------------------------
const CHARGEN = 'character_creation';
// manual_set keys that are CLI engine bookkeeping with no on-screen meaning.
const INTERNAL_KEYS = new Set(['combat', 'pause', 'eventQueue', 'pendingChoices', 'lastTestResult', 'lastRoll', 'forcedScriptRolls', 'forcedClock']);
function cliPhase(pause) {
  if (!pause) return 'none';
  if (String(pause.type).startsWith('character_creation_')) return CHARGEN;
  return pause.type;
}
const endingKind = (t) => (t === 'death' || t === 'victory' || t === 'continuation') ? t : 'other';
const cleanNums = (obj) => {
  const out = {};
  for (const k of Object.keys(obj || {}).sort()) if (obj[k] !== undefined && obj[k] !== null) out[k] = obj[k];
  return out;
};

function cliSnapshot(state, book, emu) {
  const phase = cliPhase(state.pause);
  const snap = {
    phase,
    section: state.currentSection == null ? null : String(state.currentSection),
    stats: cleanNums(state.stats),
    initialStats: cleanNums(state.initialStats),
    inventory: [...(state.inventory || [])].map(String).sort(),
    equipment: cleanNums(state.equipment),
    flags: [...(state.flags || [])].map(String).sort(),
    provisions: state.provisions || 0,
    gold: state.gold || 0,
    meals: state.meals || 0,
    abilities: [...(state.abilities || [])].sort(),
    talents: [...(state.talents || [])].sort(),
    combat: null,
    choices: null,
    ending: null,
  };
  // A pause that says "combat" with no combat behind it only arises when a
  // playbook has cleared one by hand and not yet jumped; it is not a state
  // a player can be in, so it is not compared.
  if ((phase === 'combat' || phase === 'combat_choice') && !state.combat) snap.inconsistent = true;
  if (phase === 'combat' || phase === 'combat_choice') {
    const c = state.combat || {};
    snap.combat = {
      round: c.round || 0,
      awaitingPostRound: !!c.awaitingPostRound,
      enemies: (c.enemies || []).map(e => ({ name: e.name, health: e.currentHealth })),
    };
  }
  if (phase === 'section') {
    snap.choices = emu.getAvailableActions(state, book)
      .filter(a => a.name === 'choose_section')
      .map(a => ({ target: a.target == null ? null : String(a.target), open: !!a.available }));
  }
  if (phase === 'ending') snap.ending = endingKind(state.pause.ending_type);
  return snap;
}

// Runs inside the page. Returns JSON so nothing crosses the realm boundary
// except a string.
function htmlSnapshotInPage() {
  /* global state, gameData, evaluateCondition */
  const doc = document;
  const active = doc.querySelector('.screen.active');
  const screen = active ? active.id : null;
  const live = (el) => el && el.isConnected;
  const c = window._combat;
  const combatLive = !!(c && !c.combatOver && live(c.area) && c.area.querySelector('.combat-actions button'));
  const out = {
    screen,
    section: (typeof state === 'undefined' || state.currentSection == null) ? null : String(state.currentSection),
    stats: state.stats || {},
    initialStats: state.initialStats || {},
    inventory: [...(state.inventory || [])].map(String).sort(),
    equipment: state.equipment || {},
    flags: [...(state.flags || [])].map(String).sort(),
    provisions: state.provisions || 0,
    gold: state.gold || 0,
    meals: state.meals || 0,
    abilities: [...(state.abilities || [])].sort(),
    talents: [...(state.talents || [])].sort(),
    combat: combatLive ? {
      round: c.roundNum || 0,
      awaitingPostRound: !!c.waitingForLuckChoice,
      enemies: (c.enemies || []).map(e => ({ name: e.name, health: e.currentHealth })),
    } : null,
    choices: null,
    ending: null,
    forcedQueueLeft: (window._forcedRollQueue || []).length,
  };
  if (screen === 'ending-screen') {
    const h = (doc.querySelector('#ending-screen h2') || {}).textContent || '';
    out.ending = h === 'VICTORY!' ? 'victory' : h.startsWith('TO BE CONTINUED') ? 'continuation' : h === 'YOUR ADVENTURE ENDS' ? 'death' : 'other';
  }
  const btns = [...doc.querySelectorAll('#game-content .choices')].pop();
  if (btns) {
    const sec = (gameData.sections || {})[state.currentSection] || {};
    const list = sec.choices || [];
    out.choices = [...btns.querySelectorAll('.choice-btn')].map((b, i) => ({
      target: (list[i] && list[i].target != null) ? String(list[i].target) : null,
      open: !b.classList.contains('disabled'),
    }));
  }
  return JSON.stringify(out);
}

// Which control is the player looking at? Runs inside the page; returns the
// phase name and tags the element so the driver can find it again.
function htmlDetectInPage() {
  const doc = document;
  const active = doc.querySelector('.screen.active');
  const screen = active ? active.id : null;
  if (screen === 'load-screen') return 'load';
  if (screen === 'frontmatter-screen') return 'frontmatter';
  if (screen === 'creation-screen') return 'character_creation';
  if (screen === 'ending-screen') return 'ending';
  const root = doc.getElementById('game-content');
  if (!root) return 'none';
  const probes = [
    ['.combat-actions button[onclick^="combatContinueAfterEnd"]', 'auto'],
    ['.combat-actions button[onclick^="combatTestLuck"]', 'combat'],
    ['.combat-actions button[onclick^="combatPlayerChoice"]', 'combat_choice'],
    ['.combat-actions button[onclick^="combatAttack"]', 'combat'],
    ['button[onclick^="resolveStatTest"]:not([disabled])', 'stat_test'],
    ['button[onclick^="resolveRollDice"]:not([disabled])', 'roll_dice'],
    ['#stat-test-continue', 'auto'], ['#roll-dice-continue', 'auto'], ['#script-continue', 'auto'],
    ['#return-to-caller-continue', 'auto'], ['#continue-to-ending', 'auto'],
    ['.eat-meal-area button', 'eat_meal'],
    ['#number-input', 'input_number'], ['#text-input', 'input_text'],
    ['#prompt-accept', 'prompt_choice'],
    ['.choose-items-area .choose-item-btn[data-item-id]', 'choose_items'],
    ['.choices .choice-btn', 'section'],
    ['#dead-end-reload', 'section'],
    ['#return-to-caller-input', 'return_to_caller_input'],
  ];
  let best = null;
  for (const [sel, phase] of probes) {
    const els = root.querySelectorAll(sel);
    if (!els.length) continue;
    const el = els[els.length - 1];
    if (!best || (best.el.compareDocumentPosition(el) & 4 /* FOLLOWING */)) best = { el, phase };
  }
  doc.querySelectorAll('[data-parity-auto]').forEach(e => e.removeAttribute('data-parity-auto'));
  if (!best) return 'none';
  if (best.phase === 'auto') best.el.setAttribute('data-parity-auto', '1');
  return best.phase;
}

function diff(a, b, pathPrefix, out) {
  if (a === b) return;
  const isObj = (x) => x && typeof x === 'object';
  if (isObj(a) && isObj(b) && Array.isArray(a) === Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) diff(a[k], b[k], pathPrefix ? `${pathPrefix}.${k}` : k, out);
    return;
  }
  out.push({ field: pathPrefix, cli: a === undefined ? '(absent)' : a, html: b === undefined ? '(absent)' : b });
}

const COMPARED = ['phase', 'section', 'stats', 'initialStats', 'inventory', 'equipment', 'flags',
  'provisions', 'gold', 'meals', 'abilities', 'talents', 'combat', 'choices', 'ending'];

function compareSnapshots(cli, html) {
  const out = [];
  for (const k of COMPARED) {
    // Lists read better whole than element by element.
    if (Array.isArray(cli[k]) && Array.isArray(html[k]) && typeof cli[k][0] !== 'object' && typeof html[k][0] !== 'object') {
      if (JSON.stringify(cli[k]) !== JSON.stringify(html[k])) {
        const onlyCli = cli[k].filter(x => !html[k].includes(x));
        const onlyHtml = html[k].filter(x => !cli[k].includes(x));
        out.push({
          field: k,
          cli: onlyCli.length || onlyHtml.length ? `only here: ${JSON.stringify(onlyCli)}` : cli[k],
          html: onlyCli.length || onlyHtml.length ? `only here: ${JSON.stringify(onlyHtml)}` : html[k],
        });
      }
      continue;
    }
    diff(cli[k], html[k], k, out);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pass 1 — the CLI emulator
// ---------------------------------------------------------------------------
function runCli(playbook) {
  const emu = require(path.join(ROOT, 'cli-emulator', 'play.js'));
  const realRandom = Math.random;
  let rnd = mulberry32(1);
  Math.random = () => rnd();

  const state = emu.initialState(playbook.book);
  const book = emu.loadBook(state);
  if (!(book.frontmatter && Array.isArray(book.frontmatter.pages) && book.frontmatter.pages.length)) {
    state.frontmatterDone = true;
    emu.startCharacterCreation(state, book);
  }

  const records = [];
  const chargenDice = [];   // {eager: bool, dice: [..]} in CLI order
  const start = cliSnapshot(state, book, emu);
  let failure = null;

  for (let i = 0; i < playbook.steps.length; i++) {
    const step = playbook.steps[i];
    const pauseBefore = state.pause ? JSON.parse(JSON.stringify(state.pause)) : null;
    const typeBefore = pauseBefore ? pauseBefore.type : 'none';
    let action = step.action;
    let args = step.args.slice();

    // Character-creation rolls: fix every die up front so the browser, which
    // rolls these steps in one go, can be handed the same numbers.
    const isChargenRoll = /^character_creation_roll/.test(typeBefore) && (action === 'roll' || action === 'provide_roll');
    if (isChargenRoll) {
      const shape = diceShape(pauseBefore.formula);
      const gen = mulberry32(seedFor(i) ^ 0xC0FFEE);
      const dice = action === 'provide_roll' ? flattenDice(args) : [];
      while (dice.length < shape.count) dice.push(shape.draw(gen));
      dice.length = Math.max(shape.count, 0) || dice.length;
      action = 'provide_roll';
      args = dice.map(String);
      const stepDef = ((book.character_creation || {}).steps || [])[pauseBefore.step_index] || {};
      chargenDice.push({ eager: !stepDef.condition, dice });
    }

    rnd = mulberry32(seedFor(i));
    let error = null;
    const logBefore = (state.log || []).length;
    try {
      emu.applyAction(state, book, action, args);
    } catch (e) {
      error = (e && e.stack) || String(e);
    }
    if (!error && state.pause && state.pause.type === 'error') error = `emulator error pause: ${state.pause.message}`;
    const rejected = !error && (state.log || []).slice(logBefore).find(l => /^(ERROR|Expected|Unknown action|Invalid)/.test(String(l)));

    records.push({
      index: i, line: step.line, action, args, original: [step.action, ...step.args].join(' '),
      typeBefore, pauseBefore,
      sectionBefore: records.length ? records[records.length - 1].after.section : start.section,
      before: records.length ? records[records.length - 1].after : start,
      after: cliSnapshot(state, book, emu),
      cliNote: rejected ? String(rejected) : null,
    });
    if (error) { failure = { step: i, line: step.line, action: records[i].original, error }; break; }
    if (state.pause && state.pause.type === 'ending' && !playbook.ignoreEndings) break;
  }
  Math.random = realRandom;
  return { book, records, start, chargenDice, failure, skipped: playbook.steps.length - records.length };
}

// ---------------------------------------------------------------------------
// Pass 2 — the browser emulator, in jsdom
// ---------------------------------------------------------------------------
async function openBrowserEmulator() {
  let jsdom;
  try {
    jsdom = require('jsdom');
  } catch (e) {
    const err = new Error('jsdom is not installed. Run `npm install` in the engine repo (jsdom is a devDependency).');
    err.usage = true;
    throw err;
  }
  const { JSDOM, VirtualConsole } = jsdom;
  const page = { errors: [], warnings: [], timers: [], rnd: mulberry32(1) };

  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => {
    const msg = String((e && e.message) || e);
    if (/Not implemented/.test(msg)) return;            // scrollTo and friends
    // jsdom wraps the page's own exception; the original (with index.html
    // line numbers) is on `cause` (older jsdom: `detail`).
    const inner = e && (e.cause || e.detail);
    page.errors.push(inner && inner.stack ? String(inner.stack) : (e && e.stack) || msg);
  });
  vc.on('error', (...a) => page.warnings.push('console.error: ' + a.map(String).join(' ')));
  vc.on('warn', (...a) => page.warnings.push('console.warn: ' + a.map(String).join(' ')));

  // The page is served from a made-up http origin (file: pages get no
  // localStorage in jsdom); the only thing that origin can serve is a file
  // sitting next to index.html. Nothing touches the network.
  const ORIGIN = 'http://grimoire-parity.invalid/';
  const serveLocal = jsdom.requestInterceptor((request) => {
    const u = new URL(request.url);
    const local = path.join(ROOT, decodeURIComponent(u.pathname));
    const inside = u.origin + '/' === ORIGIN && path.dirname(local) === ROOT && fs.existsSync(local);
    if (!inside) return new Response('', { status: 404 });
    return new Response(fs.readFileSync(local), { status: 200, headers: { 'content-type': 'text/javascript' } });
  });
  const dom = new JSDOM(fs.readFileSync(INDEX_HTML, 'utf8'), {
    url: ORIGIN + 'index.html',
    runScripts: 'dangerously',
    resources: { interceptors: [serveLocal] },
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(window) {
      // The emulator paces itself with setTimeout (0.5–1.5 s between events).
      // Collect those callbacks and run them as soon as the driver settles.
      window.setTimeout = (fn) => { page.timers.push(fn); return page.timers.length; };
      window.clearTimeout = () => {};
      window.Math.random = () => page.rnd();
      window.scrollTo = () => {};
      window.alert = () => {};
      window.confirm = () => true;
      try { if (window.Element) window.Element.prototype.scrollTo = () => {}; } catch (_) { /* ignore */ }
    },
  });
  const window = dom.window;
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('index.html did not finish loading in jsdom within 20 s')), 20000);
    if (window.document.readyState === 'complete') { clearTimeout(t); resolve(); return; }
    window.addEventListener('load', () => { clearTimeout(t); resolve(); });
  });
  page.window = window;
  page.document = window.document;
  page.eval = (code) => window.eval(code);
  page.close = () => window.close();
  return page;
}

function makeDriver(page, book) {
  const doc = page.document;
  const $ = (sel, root) => (root || doc).querySelector(sel);
  const $$ = (sel, root) => [...(root || doc).querySelectorAll(sel)];
  const detect = () => page.eval(`(${htmlDetectInPage.toString()})()`);
  const snapshot = () => {
    const s = JSON.parse(page.eval(`(${htmlSnapshotInPage.toString()})()`));
    s.stats = cleanNums(s.stats); s.initialStats = cleanNums(s.initialStats); s.equipment = cleanNums(s.equipment);
    s.phase = detect();
    if (s.phase !== 'section') s.choices = null;
    else if (!s.choices) s.choices = [];
    return s;
  };
  const queueLength = () => page.eval('window._forcedRollQueue.length');
  const queue = (dice) => { if (dice.length) page.eval(`window._forcedRollQueue.push(${dice.join(',')})`); };
  // Dice queued with `queue_script_rolls` stay until a script draws them
  // (the CLI keeps them across steps too); dice given to a single action
  // are dropped once that action is over. The browser has one queue for
  // both, drawn from the front, so "what is left of the sticky dice" is
  // however many of them the step did not get through.
  let sticky = 0;
  let lengthAtStepStart = 0;
  const beginStep = () => { lengthAtStepStart = queueLength(); };
  const queueSticky = (dice) => { queue(dice); sticky += dice.length; lengthAtStepStart = queueLength(); };
  const clearQueue = () => {
    const drawn = Math.max(0, lengthAtStepStart - Math.min(lengthAtStepStart, queueLength()));
    sticky = Math.max(0, sticky - drawn);
    page.eval(`window._forcedRollQueue.length = Math.min(window._forcedRollQueue.length, ${sticky})`);
  };
  const abilityRolls = { count: 0 };

  function click(el, what) {
    if (!el) return { failed: `the browser emulator shows no control for this step (${what})` };
    if (el.disabled || el.classList.contains('disabled')) return { failed: `the browser emulator shows the control for this step disabled (${what})` };
    el.click();
    return { ok: true };
  }

  // Run pending timers and press the buttons that exist only in the browser
  // (the "Continue" a player clicks after reading a result).
  function settle({ begin }) {
    for (let guard = 0; guard < 500; guard++) {
      if (page.errors.length) return;
      if (page.timers.length) {
        const run = page.timers.splice(0);
        for (const fn of run) { try { fn(); } catch (e) { page.errors.push((e && e.stack) || String(e)); } }
        continue;
      }
      const phase = detect();
      if (phase === 'auto') { $('[data-parity-auto]').click(); continue; }
      if (phase === CHARGEN) {
        // Browser-only step: an ability with `requires_roll` gets its own
        // Roll button during character creation. The CLI has no such step.
        const ar = $('#ability-roll-btn');
        if (ar) { abilityRolls.count++; ar.click(); continue; }
      }
      if (begin && phase === CHARGEN) {
        const b = $('#begin-btn');
        if (b && b.style.display !== 'none') { b.click(); continue; }
      }
      return;
    }
    page.errors.push('The browser emulator did not come to rest after 500 automatic steps (timer or Continue loop).');
  }

  const lastOf = (sel) => { const all = $$(sel, $('#game-content')); return all[all.length - 1]; };

  function inventoryRow(itemId) {
    // Mirrors updateInventory(): one row per distinct item; the starting
    // potion is hidden when it is drunk from the stat bar instead.
    const inv = JSON.parse(page.eval('JSON.stringify({inv: state.inventory, potion: (state.potion && !(typeof potionUsesItemEffect === "function" && potionUsesItemEffect())) ? state.potion : null})'));
    const potionId = inv.potion ? String(inv.potion).toLowerCase().replace(/ /g, '_') : null;
    const unique = [...new Set(inv.inv.filter(x => x !== potionId))];
    const idx = unique.indexOf(itemId);
    return idx < 0 ? null : $$('#inventory-list li')[idx];
  }

  function itemButton(action, itemId) {
    const row = inventoryRow(itemId);
    const btn = row ? $(action === 'use' ? '.use-btn' : '.equip-btn', row) : null;
    if (!btn && action === 'use') {
      // The starting potion is not listed in the browser's inventory panel;
      // its control is the potion label in the stat bar.
      const potion = page.eval('state.potion ? String(state.potion).toLowerCase().replace(/ /g, "_") : null');
      const label = $('.potion-info');
      if (potion === itemId && label) { label.click(); return { ok: true, note: 'potion-label' }; }
    }
    return click(btn, `${action} ${itemId}`);
  }

  function manualSet(args) {
    const key = args[0];
    const raw = args.slice(1).join(' ');
    let val; try { val = JSON.parse(raw); } catch (_) { val = raw; }
    if (!$('#debug-jump-input')) { const t = $('.debug-toggle'); if (t) t.click(); }
    if (key === 'currentSection') {
      const input = $('#debug-jump-input');
      if (!input) return { failed: 'the browser debug panel has no section-jump box' };
      input.value = String(val);
      const go = $$('#debug-panel button').find(b => (b.getAttribute('onclick') || '').startsWith('debugJumpToSection'));
      return click(go, 'debug panel: jump to section');
    }
    // CLI-internal bookkeeping: the browser's section jump resets its own
    // equivalents, so there is nothing to click or write.
    if (INTERNAL_KEYS.has(key)) return { ok: true };
    if (key === 'activeCombat') { page.eval(`state.activeCombat = ${JSON.stringify(val)}`); return { ok: true }; }
    if (key.startsWith('stats.')) {
      const name = key.slice(6);
      const sel = $('#debug-stat-name');
      const box = $('#debug-stat-value');
      const has = sel && [...sel.options].some(o => o.value === name);
      if (has && box && Number.isInteger(val)) {
        sel.value = name; box.value = String(val);
        const set = $$('#debug-panel button').find(b => (b.getAttribute('onclick') || '').startsWith('debugSetStat'));
        return click(set, 'debug panel: set stat');
      }
      page.eval(`state.stats[${JSON.stringify(name)}] = ${JSON.stringify(val)}; updateStatBar(); if (typeof refreshVisibleChoices === "function") refreshVisibleChoices();`);
      return { ok: true };
    }
    // No debug control for the rest: write it the way the CLI does.
    if (key === 'flags') page.eval(`state.flags = new Set(${JSON.stringify(val)})`);
    else if (key === 'visitedSections') page.eval(`state.visitedSections = new Set(${JSON.stringify(val)}.map(String))`);
    else page.eval(`state[${JSON.stringify(key)}] = ${JSON.stringify(val)}`);
    page.eval('updateStatBar(); updateInventory(); if (typeof refreshVisibleChoices === "function") refreshVisibleChoices();');
    return { ok: true };
  }

  // Translate one CLI action into what a player does in the browser.
  function perform(rec) {
    const { action, args, typeBefore } = rec;
    const dice = () => flattenDice(args);

    if (action === 'manual_set') return manualSet(args);
    if (action === 'state') return { ok: true };
    if (action === 'queue_script_rolls') { queueSticky(dice()); return { ok: true, keepQueue: true }; }
    if (action === 'set_clock') return { unsupported: true };

    if (typeBefore === 'frontmatter') {
      const next = () => $('#frontmatter-next-btn');
      const onFm = () => detect() === 'frontmatter';
      if (action === 'next_page') return onFm() ? click(next(), 'frontmatter Continue') : { ok: true };
      if (action === 'skip_frontmatter') {
        for (let n = 0; n < 1000 && onFm(); n++) next().click();
        return { ok: true };
      }
      return { unsupported: true };
    }

    if (typeBefore.startsWith('character_creation_')) {
      if (action === 'roll' || action === 'provide_roll') return { ok: true };       // already rolled from the queue
      if (typeBefore === 'character_creation_choose_one' && action === 'choose') {
        const want = args.join(' ');
        const options = rec.pauseBefore.options || [];
        let idx = options.indexOf(want);
        if (idx < 0) idx = options.findIndex(o => String(o).toLowerCase() === want.toLowerCase());
        return click($$('#potion-choices .potion-btn')[idx], `choose "${want}"`);
      }
      if ((typeBefore === 'character_creation_choose_abilities' && action === 'choose_abilities') ||
          (typeBefore === 'character_creation_choose_talents' && action === 'choose_talents')) {
        const kind = action === 'choose_abilities' ? 'ability' : 'talent';
        const box = action === 'choose_abilities' ? '#abilities-section' : '#talents-section';
        for (const name of args) {
          const el = $$(`${box} .choose-item-btn`).find(b => b.dataset[kind] === name);
          const r = click(el, `pick ${kind} "${name}"`);
          if (!r.ok) return r;
        }
        return click($(`#confirm-${kind === 'ability' ? 'abilities' : 'talents'}-btn`), `confirm ${kind} picks`);
      }
      if (typeBefore === 'character_creation_distribute' && action === 'distribute') {
        for (const pair of args) {
          const [name, v] = pair.split('=');
          const want = Number(v);
          for (let n = 0; n < 500; n++) {
            const row = $$('#distribute-section .distribute-row').find(r => $('.stat-name', r).textContent === name);
            if (!row) return { failed: `the browser emulator has no row for ${name} in the points screen` };
            const cur = Number($('.stat-value', row).textContent);
            if (cur === want) break;
            const r = click($(`button[data-delta="${cur < want ? '+1' : '-1'}"]`, row), `adjust ${name}`);
            if (!r.ok) return r;
          }
        }
        return click($('#confirm-distribute-btn'), 'confirm point allocation');
      }
      return { unsupported: true };
    }

    switch (typeBefore) {
      case 'section': {
        if (action === 'choose_section') {
          const box = lastOf('.choices');
          const btn = box ? $$('.choice-btn', box)[Number(args[0])] : null;
          return click(btn, `choice ${args[0]}`);
        }
        if (action === 'use' || action === 'equip' || action === 'unequip') return itemButton(action, args[0]);
        return { unsupported: true };
      }
      case 'stat_test':
        if (action !== 'roll' && action !== 'provide_roll') return { unsupported: true };
        queue(dice());
        return click(lastOf('button[onclick^="resolveStatTest"]:not([disabled])'), 'stat test Roll');
      case 'roll_dice':
        if (action !== 'roll' && action !== 'provide_roll') return { unsupported: true };
        queue(dice());
        return click(lastOf('button[onclick^="resolveRollDice"]:not([disabled])'), 'dice Roll');
      case 'eat_meal': {
        const area = lastOf('.eat-meal-area');
        const by = (prefix) => area ? $$('button', area).find(b => (b.getAttribute('onclick') || '').startsWith(prefix)) : null;
        if (action === 'eat') return click(by('doEatMeal('), 'Eat');
        if (action === 'skip') return click(by('skipMeal'), 'Skip meal');
        if (action.startsWith('eat_')) return click(by(`doEatNamedConsumable('${action.slice(4)}'`), `Eat ${action.slice(4)}`);
        // The CLI treats any other action at a meal prompt as declining it.
        if (JSON.stringify(rec.before) !== JSON.stringify(rec.after)) return click(by('skipMeal'), `Skip meal (the CLI took "${action}" as declining)`);
        return { unsupported: true };
      }
      case 'input_number': {
        if (action !== 'submit_number') return { unsupported: true };
        const box = $('#number-input');
        if (!box) return { failed: 'the browser emulator shows no number box' };
        box.value = String(args[0]);
        return click($$('button', box.parentNode).find(b => (b.getAttribute('onclick') || '').startsWith('submitNumber')), 'Submit number');
      }
      case 'input_text': {
        if (action !== 'submit_text') return { unsupported: true };
        const box = $('#text-input');
        if (!box) return { failed: 'the browser emulator shows no text box' };
        box.value = args.join(' ');
        return click($$('button', box.parentNode).find(b => (b.getAttribute('onclick') || '').startsWith('submitText')), 'Submit text');
      }
      case 'prompt_choice':
        if (action === 'accept') return click($('#prompt-accept'), 'accept');
        if (action === 'decline') return click($('#prompt-decline'), 'decline');
        return { unsupported: true };
      case 'combat_choice': {
        if (action !== 'accept' && action !== 'decline') return { unsupported: true };
        queue(dice());
        return click(lastOf(`.combat-actions button[onclick="combatPlayerChoice('${action}')"]`), `combat ${action}`);
      }
      case 'choose_items': {
        if (action !== 'select_items') return { unsupported: true };
        const area = () => lastOf('.choose-items-area');
        for (const id of args) {
          const el = area() ? $$('.choose-item-btn', area()).find(b => b.dataset.itemId === id) : null;
          const r = click(el, `select item ${id}`);
          if (!r.ok) return r;
        }
        return click(area() ? ($('#confirm-items-btn', area()) || $('#confirm-remove-btn', area())) : null, 'confirm item selection');
      }
      case 'combat': {
        const btn = (fn) => lastOf(`.combat-actions button[onclick^="${fn}"]`);
        // The CLI lets a playbook attack or flee straight through a pending
        // post-round offer (e.g. "Test your Luck?"); a player in the browser
        // has to decline it first.
        if ((action === 'attack' || action === 'flee') && rec.pauseBefore && btn('combatSkipLuck') && !btn('combatAttack')) {
          btn('combatSkipLuck').click();
          settle({ begin: false });
          if (page.errors.length) return { ok: true };
          if (!btn(action === 'attack' ? 'combatAttack' : 'combatFlee')) {
            return { failed: `declining the post-round offer ended or changed the fight in the browser, so "${action}" has no button (the CLI ran "${action}" without declining first)` };
          }
        }
        if (action === 'attack') { queue(dice()); return click(btn('combatAttack'), 'Attack'); }
        if (action === 'flee') return click(btn('combatFlee'), 'Flee');
        if (action === 'post_round') { queue(dice()); return click(btn('combatTestLuck'), 'post-round action'); }
        if (action === 'skip_post_round') {
          // Declining an offer the CLI never made is a no-op there; treat it
          // the same way here if the browser has nothing to decline.
          const cliWasOffering = !!(rec.before.combat && rec.before.combat.awaitingPostRound);
          if (!cliWasOffering && !btn('combatSkipLuck')) return { ok: true };
          return click(btn('combatSkipLuck'), 'skip post-round action');
        }
        if (action === 'provide_roll') { queue(dice()); return { ok: true, keepQueue: true }; }
        if (action === 'use' || action === 'equip' || action === 'unequip') return itemButton(action, args[0]);
        return { unsupported: true };
      }
      default:
        return { unsupported: true };
    }
  }

  async function loadBook(bookPath, text) {
    const input = $('#file-input');
    const file = new page.window.File([text], path.basename(bookPath), { type: 'application/json' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    for (let n = 0; n < 400; n++) {
      await new Promise(r => setTimeout(r, 5));
      if (page.errors.length) return;
      const err = ($('#load-error') || {}).textContent;
      if (err) { page.errors.push(`The browser emulator refused the book: ${err}`); return; }
      if (detect() !== 'load') return;
    }
    page.errors.push('The browser emulator did not leave the load screen within 2 s of being given the book.');
  }

  function declineExtraPostRound() {
    const skip = lastOf('.combat-actions button[onclick^="combatSkipLuck"]');
    if (!skip || detect() !== 'combat') return false;
    skip.click();
    settle({ begin: false });
    return true;
  }

  return { detect, snapshot, queue, clearQueue, beginStep, settle, perform, loadBook, declineExtraPostRound, abilityRolls };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const o = { file: null, book: null, keepGoing: false, json: null, quiet: false, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--book') o.book = argv[++i];
    else if (a === '--json') o.json = argv[++i];
    else if (a === '--keep-going') o.keepGoing = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--verbose') o.verbose = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (!o.file) o.file = a;
    else o.bad = a;
  }
  return o;
}

const short = (v) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s.length > 160 ? s.slice(0, 157) + '...' : s; };

async function run(opts) {
  const playbook = loadPlaybook(opts.file, opts.book);
  if (!playbook.book) { const e = new Error('No book: add a `# book <path>` line to the playbook or pass --book <path>.'); e.usage = true; throw e; }
  if (!fs.existsSync(playbook.book)) { const e = new Error(`Book not found: ${playbook.book}`); e.usage = true; throw e; }

  const result = {
    playbook: opts.file, book: playbook.book, steps_in_playbook: playbook.steps.length,
    steps_run_cli: 0, steps_compared: 0, cli_failure: null,
    disagreements: [], html_errors: [], html_warnings: 0, notes: [], verdict: null,
  };
  const say = (s) => { if (!opts.quiet) console.log(s); };

  // Pass 1
  const cli = runCli(playbook);
  result.steps_run_cli = cli.records.length;
  if (cli.failure) {
    result.cli_failure = cli.failure;
    result.verdict = 'cli_failed';
    return result;
  }

  // Pass 2
  const page = await openBrowserEmulator();
  const drv = makeDriver(page, cli.book);
  try {
    if (page.errors.length) {
      const error = page.errors.splice(0).join('\n');
      result.html_errors.push({ step: 0, where: 'while loading index.html', error });
      say('✗ index.html threw while loading in jsdom:');
      for (const l of error.split('\n').slice(0, 8)) say('    ' + l);
      result.verdict = 'html_crashed';
      return result;
    }
    if (!page.eval('typeof LuaEngine !== "undefined" && LuaEngine.available')) {
      result.notes.push('The Lua engine (fengari-web.js) did not load in jsdom; scripted combat and script events will not run.');
    }
    // Hand the browser every character-creation die in the order it will
    // ask for them: unconditional roll steps first, then the rest.
    drv.queue([...cli.chargenDice.filter(d => d.eager), ...cli.chargenDice.filter(d => !d.eager)].flatMap(d => d.dice));
    await drv.loadBook(playbook.book, fs.readFileSync(playbook.book, 'utf8'));

    let known = new Set();
    let inSetup = true;       // frontmatter + character creation
    let fmNoted = false;
    const extraPostRound = [];
    const ignoredNoOps = [];
    const stopHere = () => !opts.keepGoing;

    const report = (rec, kind, lines) => {
      result.disagreements.push({ step: rec ? rec.index + 1 : 0, line: rec ? rec.line : null, action: rec ? rec.original : '(start)', kind, details: lines });
      say(`\n✗ step ${rec ? rec.index + 1 : 0}${rec && rec.line ? ` (playbook line ${rec.line})` : ''}: ${rec ? rec.original : '(start)'}`);
      if (rec) say(`    CLI was at section ${rec.sectionBefore ?? '—'}, waiting on: ${rec.typeBefore}`);
      for (const l of lines) say('    ' + l);
    };
    const takeErrors = (rec, where) => {
      if (!page.errors.length) return false;
      const error = page.errors.splice(0).join('\n');
      result.html_errors.push({ step: rec ? rec.index + 1 : 0, line: rec ? rec.line : null, action: rec ? rec.original : '(start)', where, error });
      say(`\n✗ step ${rec ? rec.index + 1 : 0}${rec && rec.line ? ` (playbook line ${rec.line})` : ''}: ${rec ? rec.original : '(start)'}`);
      say(`    The browser emulator threw ${where}:`);
      for (const l of error.split('\n').slice(0, 8)) say('      ' + l);
      return true;
    };
    const compare = (rec, cliSnap) => {
      const html = drv.snapshot();
      const diffs = compareSnapshots(cliSnap, html);
      const fresh = diffs.filter(d => !known.has(d.field));
      known = new Set(diffs.map(d => d.field));
      result.steps_compared++;
      if (fresh.length) {
        report(rec, 'state', fresh.map(d => `${d.field}: CLI ${short(d.cli)} | browser ${short(d.html)}`));
        return false;
      }
      return true;
    };

    let halted = takeErrors(null, 'while starting the book');
    if (!halted && cliPhase({ type: 'x' }) && cli.start.phase !== CHARGEN && cli.start.phase !== 'frontmatter') {
      // A book with no interactive setup at all: the CLI is already in play.
      drv.settle({ begin: true });
      inSetup = false;
    }

    for (const rec of cli.records) {
      if (halted) break;
      page.rnd = mulberry32(seedFor(rec.index));
      if (!inSetup) drv.beginStep();
      const r = drv.perform(rec);
      // An action the CLI was not waiting for and that changed nothing there
      // (a playbook's leftover `skip_post_round` after a fight has ended,
      // say) needs no counterpart in the browser.
      if (r.unsupported && JSON.stringify(rec.before) === JSON.stringify(rec.after)) {
        ignoredNoOps.push(rec.index + 1);
        continue;
      }
      if (r.unsupported) {
        report(rec, 'unsupported', [`This runner has no browser equivalent for "${rec.action}" while the CLI waits on ${rec.typeBefore}.`]);
        result.verdict = 'unsupported';
        halted = true; break;
      }
      if (r.failed) {
        if (takeErrors(rec, 'before the step could be played')) { halted = true; break; }
        report(rec, 'control', [`${r.failed}.`, `The browser emulator is showing: ${drv.detect()}.`]);
        if (process.env.PARITY_DEBUG) console.log((page.document.querySelector('.screen.active') || page.document.body).textContent.replace(/\s+/g, ' ').slice(-1500));
        halted = true; break;
      }
      const stillSetup = rec.after.phase === CHARGEN || rec.after.phase === 'frontmatter';
      drv.settle({ begin: !stillSetup });
      if (takeErrors(rec, 'while playing this step')) { halted = true; break; }

      if (stillSetup) {
        // The browser rolls character creation ahead of the CLI, so only the
        // screen is comparable until creation is finished on both sides.
        const phase = drv.detect();
        const cliOn = rec.after.phase;
        // Frontmatter page counts may differ (the browser hides pages marked
        // show_at_start: false; the CLI pages through all of them). That is
        // presentation, not game state, so it is noted rather than failed.
        if (cliOn === 'frontmatter' && phase !== 'frontmatter' && !fmNoted) {
          fmNoted = true;
          result.notes.push('Frontmatter: the browser showed fewer start-up pages than the CLI (pages marked show_at_start: false are reference-only in the browser).');
        }
        continue;
      }
      if (inSetup) {
        inSetup = false;
        const left = drv.snapshot().forcedQueueLeft;
        if (drv.abilityRolls.count) result.notes.push(`Character creation: the browser made ${drv.abilityRolls.count} ability roll(s) through an ability's requires_roll; the CLI emulator has no such step, so any flag it sets exists only in the browser.`);
        if (left) result.notes.push(`Character creation: the browser left ${left} provided dice unused (the two emulators rolled a different number of dice).`);
      }
      // Known difference, tolerated and counted: after a wounding round the
      // browser always offers the post-round action; the CLI withholds it once
      // either fighter is at zero. Decline it in the browser and carry on.
      if (!(rec.after.combat && rec.after.combat.awaitingPostRound) && drv.declineExtraPostRound()) {
        extraPostRound.push(rec.index + 1);
        if (takeErrors(rec, 'while declining a post-round offer')) { halted = true; break; }
      }
      if (!r.keepQueue) drv.clearQueue();
      // `manual_set combat null` / `manual_set pause null` put the CLI into an
      // in-between state that only makes sense once the section jump that
      // follows has happened; the browser's jump does all three at once.
      if (rec.action === 'manual_set' && (INTERNAL_KEYS.has(rec.args[0]) || rec.args[0] === 'activeCombat')) continue;
      if (rec.after.phase === 'none' || rec.after.inconsistent) continue;    // CLI pause cleared by hand: nothing on screen to compare with
      if (opts.verbose) say(`  ok ${String(rec.index + 1).padStart(4)}  ${rec.original}  → §${rec.after.section} (${rec.after.phase})`);
      if (process.env.PARITY_DUMP_STEP && Number(process.env.PARITY_DUMP_STEP) === rec.index + 1) {
        console.log(page.document.getElementById('game-content').textContent.replace(/\s+/g, ' ').slice(0, 3000));
        console.log(page.eval('JSON.stringify({inv: state.inventory, stats: state.stats})'));
      }
      if (!compare(rec, rec.after) && stopHere()) { halted = true; break; }
    }
    if (extraPostRound.length) {
      result.notes.push(`Post-round offer: ${extraPostRound.length} time(s) the browser offered the post-round action (e.g. "Test your Luck?") when the CLI did not, because a fighter was already at zero; declined in the browser (steps ${extraPostRound.slice(0, 12).join(', ')}${extraPostRound.length > 12 ? ', …' : ''}).`);
    }
    if (ignoredNoOps.length) {
      result.notes.push(`${ignoredNoOps.length} playbook action(s) did nothing in the CLI (not valid for what it was waiting on) and were skipped in the browser (steps ${ignoredNoOps.slice(0, 12).join(', ')}${ignoredNoOps.length > 12 ? ', …' : ''}).`);
    }
    result.html_warnings = page.warnings.length;
    if (opts.verbose && page.warnings.length) for (const w of [...new Set(page.warnings)].slice(0, 20)) say('  browser ' + w);
  } finally {
    page.close();
  }

  if (!result.verdict) {
    result.verdict = result.html_errors.length ? 'html_crashed' : result.disagreements.length ? 'diverged' : 'parity';
  }
  result.final = cli.records.length ? { section: cli.records[cli.records.length - 1].after.section, phase: cli.records[cli.records.length - 1].after.phase, ending: cli.records[cli.records.length - 1].after.ending } : null;
  return result;
}

function summarize(result) {
  const lines = [];
  lines.push('');
  lines.push(`HTML / CLI parity — ${path.basename(result.playbook)} on ${path.basename(result.book)}`);
  lines.push(`  steps in playbook: ${result.steps_in_playbook}   played in CLI: ${result.steps_run_cli}   compared in browser: ${result.steps_compared}`);
  if (result.final) lines.push(`  CLI finished at section ${result.final.section} (${result.final.phase}${result.final.ending ? ': ' + result.final.ending : ''})`);
  for (const n of result.notes) lines.push(`  note: ${n}`);
  switch (result.verdict) {
    case 'parity':
      lines.push('OK — the browser emulator followed every step and agreed with the CLI emulator.');
      break;
    case 'cli_failed':
      lines.push(`CLI FAILED at step ${result.cli_failure.step + 1} (line ${result.cli_failure.line}): ${result.cli_failure.action}`);
      lines.push('  ' + String(result.cli_failure.error).split('\n')[0]);
      lines.push('  Fix the playbook or the book against the CLI emulator first (cli-emulator/replay.js); nothing was run in the browser.');
      break;
    case 'html_crashed':
      lines.push(`FAILED — the browser emulator threw ${result.html_errors.length} error(s); first at step ${result.html_errors[0].step}.`);
      break;
    case 'unsupported':
      lines.push('STOPPED — the playbook uses an action this runner cannot mirror in the browser (see above).');
      break;
    default:
      lines.push(`FAILED — ${result.disagreements.length} disagreement(s) between the emulators; first at step ${result.disagreements[0].step}.`);
  }
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.file || opts.bad) {
    console.error('Usage: html-parity.js <playbook.script | actions.json> [--book <book.json>] [--keep-going] [--json <out.json>] [--quiet] [--verbose]');
    process.exit(2);
  }
  let result;
  try {
    result = await run(opts);
  } catch (e) {
    console.error((e && e.usage) ? e.message : (e && e.stack) || String(e));
    process.exit(2);
  }
  console.log(summarize(result));
  if (opts.json) fs.writeFileSync(opts.json, JSON.stringify(result, null, 2));
  process.exit(result.verdict === 'parity' ? 0 : (result.verdict === 'cli_failed' ? 2 : 1));
}

if (require.main === module) main();

module.exports = { run, summarize, loadPlaybook, compareSnapshots };
