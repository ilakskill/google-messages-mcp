// Tests for the rule engine and data model in extension/core.js. No framework: node:assert only.
// core.js is a classic script (the repo is "type": "module"), so evaluate it via new Function.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(root, 'extension', 'core.js'), 'utf8');
const mod = { exports: {} };
new Function('module', src)(mod); // same realm, so deepStrictEqual prototypes line up
const C = mod.exports;

let passed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }
async function runAll() {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('ok   ' + name); }
    catch (e) { console.error('FAIL ' + name + '\n' + (e.stack || e)); process.exitCode = 1; }
  }
  console.log(`\n${passed}/${queue.length} test(s) passed`);
}

const convo = (o) => ({ id: 'c1', name: 'Alice', snippet: 'hello', unread: false, ...o });
const cond = (type, value = '', negate = false) => ({ type, value, negate });
const rule = (o) => ({
  id: 'r' + Math.random(), name: 'r', enabled: true, match: 'all', conditions: [], continue: false,
  ...o, actions: { folder: null, highlight: null, pin: false, mute: false, ...(o.actions || {}) }
});

test('looksLikePhone: numbers and short codes', () => {
  for (const s of ['+1 (615) 555-1212', '615-555-1212', '6155551212', '72975', '+447911123456']) assert.equal(C.looksLikePhone(s), true, s);
  for (const s of ['Alice', 'Bank 12345', '123', '', 'Mom 2', '1234567890123456']) assert.equal(C.looksLikePhone(s), false, s);
});

test('conditions: contains / equals / regex are case-insensitive', () => {
  const c = convo({ name: 'Acme Bank', snippet: 'Your code is 123456' });
  assert.ok(C.conditionMatches(cond('name_contains', 'bank'), c));
  assert.ok(C.conditionMatches(cond('name_equals', 'acme bank'), c));
  assert.ok(!C.conditionMatches(cond('name_equals', 'acme'), c));
  assert.ok(C.conditionMatches(cond('name_regex', '^acme\\b'), c));
  assert.ok(C.conditionMatches(cond('snippet_contains', 'CODE IS'), c));
  assert.ok(C.conditionMatches(cond('snippet_regex', '\\b\\d{6}\\b'), c));
});

test('conditions: empty value and invalid regex never match; negate flips', () => {
  const c = convo();
  assert.equal(C.conditionMatches(cond('name_contains', ''), c), false);
  assert.equal(C.conditionMatches(cond('name_regex', '('), c), false);
  assert.equal(C.conditionMatches(cond('name_regex', 'x'.repeat(201)), c), false);
  assert.equal(C.conditionMatches(cond('name_contains', 'ali', true), c), false);
  assert.equal(C.conditionMatches(cond('name_contains', 'zzz', true), c), true);
});

test('conditions: unread and phone', () => {
  assert.ok(C.conditionMatches(cond('unread'), convo({ unread: true })));
  assert.ok(!C.conditionMatches(cond('unread'), convo()));
  assert.ok(C.conditionMatches(cond('name_is_phone'), convo({ name: '72975' })));
});

test('rule: all vs any; empty conditions or disabled never match', () => {
  const c = convo({ name: 'Acme', snippet: 'sale today', unread: false });
  const cs = [cond('name_contains', 'acme'), cond('unread')];
  assert.equal(C.ruleMatches(rule({ match: 'all', conditions: cs }), c), false);
  assert.equal(C.ruleMatches(rule({ match: 'any', conditions: cs }), c), true);
  assert.equal(C.ruleMatches(rule({ conditions: [] }), c), false);
  assert.equal(C.ruleMatches(rule({ enabled: false, conditions: [cond('name_contains', 'acme')] }), c), false);
});

test('engine: first matching rule wins', () => {
  const rules = [
    rule({ id: 'a', conditions: [cond('name_contains', 'bank')], actions: { folder: 'F1' } }),
    rule({ id: 'b', conditions: [cond('name_contains', 'bank')], actions: { folder: 'F2', pin: true } })
  ];
  const r = C.evaluateRules(rules, convo({ name: 'My Bank' }));
  assert.equal(r.folderId, 'F1');
  assert.equal(r.pin, false);
  assert.deepEqual(r.matched, ['a']);
});

test('engine: "continue" lets later rules add unset actions; first folder/highlight stays', () => {
  const rules = [
    rule({ id: 'a', continue: true, conditions: [cond('name_contains', 'bank')], actions: { folder: 'F1', highlight: '#ff0000' } }),
    rule({ id: 'b', continue: true, conditions: [cond('unread')], actions: { folder: 'F2', highlight: '#00ff00', mute: true } }),
    rule({ id: 'c', conditions: [cond('name_contains', 'bank')], actions: { pin: true } }),
    rule({ id: 'd', conditions: [cond('name_contains', 'bank')], actions: { folder: 'F9' } })
  ];
  const r = C.evaluateRules(rules, convo({ name: 'My Bank', unread: true }));
  assert.equal(r.folderId, 'F1');
  assert.equal(r.highlight, '#ff0000');
  assert.equal(r.mute, true);
  assert.equal(r.pin, true);
  assert.deepEqual(r.matched, ['a', 'b', 'c']); // c has no continue, so d is not reached
});

test('engine: no match yields neutral result', () => {
  const r = C.evaluateRules([rule({ conditions: [cond('name_contains', 'zzz')], actions: { pin: true } })], convo());
  assert.deepEqual(r, { folderId: null, highlight: null, pin: false, mute: false, matched: [] });
});

test('classify: manual assignment beats rules; NONE keeps unfiled; clearing restores rules', () => {
  const s = C.defaultSettings();
  const f1 = C.addFolder(s, 'Banks', '#112233');
  const f2 = C.addFolder(s, 'Family');
  s.rules.push(rule({ conditions: [cond('name_contains', 'bank')], actions: { folder: f1.id, pin: true } }));
  const c = convo({ id: 'c9', name: 'My Bank' });
  assert.equal(C.classify(s, c).folderId, f1.id);
  assert.equal(C.classify(s, c).source, 'rule');
  C.setAssignment(s, 'c9', 'My Bank', f2.id);
  assert.equal(C.classify(s, c).folderId, f2.id);
  assert.equal(C.classify(s, c).source, 'manual');
  assert.equal(C.classify(s, c).pin, true, 'rule display actions still apply');
  C.setAssignment(s, 'c9', 'My Bank', C.NONE_FOLDER);
  assert.equal(C.classify(s, c).folderId, null);
  C.setAssignment(s, 'c9', 'My Bank', null);
  assert.equal(C.classify(s, c).folderId, f1.id);
  assert.throws(() => C.setAssignment(s, 'c9', 'x', 'nope'), /Unknown folder/);
});

test('filters: folder selection and search', () => {
  assert.ok(C.matchesFolderFilter('all', null));
  assert.ok(C.matchesFolderFilter('unfiled', null));
  assert.ok(!C.matchesFolderFilter('unfiled', 'F'));
  assert.ok(C.matchesFolderFilter('F', 'F'));
  assert.ok(!C.matchesFolderFilter('F', 'G'));
  const c = convo({ name: 'Acme Bank', snippet: 'Your statement is ready' });
  assert.ok(C.matchesSearch(c, ''));
  assert.ok(C.matchesSearch(c, 'ACME statement'));
  assert.ok(!C.matchesSearch(c, 'acme refund'));
});

test('normalize: defaults, coercion, and pruning of dangling references', () => {
  assert.deepEqual(C.normalizeSettings(null), C.defaultSettings());
  assert.deepEqual(C.normalizeSettings('junk'), C.defaultSettings());
  const n = C.normalizeSettings({
    folders: [{ id: 'a', name: ' Work ', color: '#ABC' }, { id: 'a', name: 'Dup id', color: 'red' }, { name: '' }, null],
    rules: [{ id: 'r1', conditions: [{ type: 'bogus' }, { type: 'unread' }], actions: { folder: 'missing', highlight: 'nope', pin: 'yes' } }],
    assignments: { c1: { folderId: 'a', label: 'X' }, c2: { folderId: 'gone' }, c3: 5 },
    ui: { currentFolder: 'deleted' }
  });
  assert.equal(n.version, C.SCHEMA_VERSION);
  assert.equal(n.folders.length, 2);
  assert.equal(n.folders[0].name, 'Work');
  assert.equal(n.folders[0].color, '#aabbcc');
  assert.notEqual(n.folders[1].id, 'a', 'duplicate id regenerated');
  assert.match(n.folders[1].color, /^#[0-9a-f]{6}$/);
  assert.equal(n.rules[0].conditions.length, 1);
  assert.equal(n.rules[0].actions.folder, null);
  assert.equal(n.rules[0].actions.highlight, null);
  assert.equal(n.rules[0].actions.pin, false, 'only literal true counts');
  assert.deepEqual(Object.keys(n.assignments), ['c1']);
  assert.equal(n.ui.currentFolder, 'all');
});

test('normalize: __proto__ keys in assignments do not pollute', () => {
  const n = C.normalizeSettings(JSON.parse('{"folders":[{"id":"a","name":"A"}],"assignments":{"__proto__":{"folderId":"a"},"ok":{"folderId":"a"}}}'));
  assert.deepEqual(Object.keys(n.assignments), ['ok']);
  assert.equal({}.folderId, undefined);
});

test('removeFolder cleans assignments, rule targets and current selection', () => {
  const s = C.defaultSettings();
  const f = C.addFolder(s, 'Temp');
  C.setAssignment(s, 'c1', 'A', f.id);
  s.rules.push(rule({ conditions: [cond('unread')], actions: { folder: f.id } }));
  s.ui.currentFolder = f.id;
  C.removeFolder(s, f.id);
  assert.equal(s.folders.length, 0);
  assert.deepEqual(s.assignments, {});
  assert.equal(s.rules[0].actions.folder, null);
  assert.equal(s.ui.currentFolder, 'all');
});

test('export/import round trip and rejection of bad input', () => {
  const s = C.defaultSettings();
  const f = C.addFolder(s, 'Banks', '#123456');
  s.rules.push(rule({ id: 'rx', name: 'Banks', conditions: [cond('name_regex', 'bank')], actions: { folder: f.id, highlight: '#ffcc00', pin: true } }));
  C.setAssignment(s, 'conv-1', 'Bob', f.id);
  const text = C.exportJson(s);
  assert.equal(JSON.parse(text).version, C.SCHEMA_VERSION);
  const back = C.importJson(text);
  assert.deepEqual(back, C.normalizeSettings(s));
  assert.throws(() => C.importJson('not json'), /Not valid JSON/);
  assert.throws(() => C.importJson('[1,2]'), /Expected a JSON object/);
  assert.throws(() => C.importJson(JSON.stringify({ version: C.SCHEMA_VERSION + 1 })), /newer version/);
});

test('migrate: missing version is upgraded to current', () => {
  const n = C.normalizeSettings({ folders: [{ id: 'a', name: 'A' }] });
  assert.equal(n.version, C.SCHEMA_VERSION);
  assert.equal(n.folders.length, 1);
});

test('moveItem swaps and clamps', () => {
  assert.deepEqual(C.moveItem([1, 2, 3], 0, 1), [2, 1, 3]);
  assert.deepEqual(C.moveItem([1, 2, 3], 0, -1), [1, 2, 3]);
  assert.deepEqual(C.moveItem([1, 2, 3], 2, 1), [1, 2, 3]);
});

test('storage adapter: load/save through a fake adapter; bad data falls back to defaults', async () => {
  const mem = {};
  const adapter = { get: async (k) => mem[k], set: async (k, v) => { mem[k] = v; } };
  const s = await C.loadSettings(adapter);
  assert.deepEqual(s, C.defaultSettings());
  C.addFolder(s, 'X');
  await C.saveSettings(adapter, s);
  assert.equal((await C.loadSettings(adapter)).folders[0].name, 'X');
  mem[C.STORAGE_KEY] = { version: 999 };
  const origWarn = console.warn; console.warn = () => {};
  try { assert.deepEqual(await C.loadSettings(adapter), C.defaultSettings()); } finally { console.warn = origWarn; }
});

test('selectors: same ordered fallbacks as src/browser.mjs SELECTORS (no invented ones)', () => {
  const b = fs.readFileSync(path.join(root, 'src', 'browser.mjs'), 'utf8');
  for (const [key, list] of Object.entries(C.SELECTORS)) {
    for (const sel of list) {
      assert.ok(b.includes(`'${sel}'`), `${key}: selector ${sel} not found in browser.mjs`);
    }
  }
});

test('safety: sources contain no network, click, innerHTML or eval calls', () => {
  const files = ['core.js', 'content.js', 'options.js'].map((f) => [f, fs.readFileSync(path.join(root, 'extension', f), 'utf8')]);
  const forbidden = [/\.click\s*\(/, /innerHTML/, /outerHTML/, /insertAdjacentHTML/, /\bfetch\s*\(/, /XMLHttpRequest/, /sendBeacon/, /\beval\s*\(/, /new Function/, /dispatchEvent/, /document\.write/];
  for (const [name, code] of files) {
    const stripped = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const re of forbidden) assert.ok(!re.test(stripped), `${name} matches forbidden ${re}`);
  }
  const m = JSON.parse(fs.readFileSync(path.join(root, 'extension', 'manifest.json'), 'utf8'));
  assert.deepEqual(m.permissions, ['storage']);
  assert.equal(m.host_permissions, undefined);
  assert.deepEqual(m.content_scripts[0].matches, ['https://messages.google.com/web/*']);
});

await runAll();
