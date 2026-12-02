/*
 * Google Messages Manager - shared core.
 *
 * Loaded as a plain script by the extension (content script + options page) and inlined into the
 * userscript by scripts/build-userscript.mjs. No dependencies, no bundler.
 *
 * SAFETY CONTRACT: this code only READS Google Messages' DOM and toggles CSS classes on it. It never
 * clicks, types into, or dispatches events on anything Google owns, never opens Google's menus, and
 * makes no network requests. All persistence goes through the storage adapter (local browser storage).
 *
 * Sections:
 *   1. Constants and selectors (copied from src/browser.mjs SELECTORS, verified live 2026-12-02)
 *   2. Data model (defaults, normalize, migrate, import/export, mutations)  - pure
 *   3. Rule engine                                                           - pure
 *   4. Storage adapter interface
 *   5. DOM layer (read rows, decorate, folder bar, menus, manager UI, start)
 */
(function (root) {
  'use strict';

  // ---------------------------------------------------------------------------
  // 1. Constants and selectors
  // ---------------------------------------------------------------------------
  var SCHEMA_VERSION = 1;
  var STORAGE_KEY = 'gmm_settings';
  var LOG = '[GMM]';
  var NONE_FOLDER = '__none__'; // manual "keep unfiled" marker (overrides rules)
  var DEFAULT_COLORS = ['#1a73e8', '#188038', '#e37400', '#d93025', '#9334e6', '#12b5cb', '#e52592', '#5f6368'];
  var UNSAFE_KEYS = { __proto__: 1, constructor: 1, prototype: 1 };

  // Ordered-fallback lists, same entries/order as SELECTORS in src/browser.mjs (only the ones needed).
  // The first selector that matches anything wins.
  var SELECTORS = {
    conversationList: [
      'mws-conversations-list nav',
      'mws-conversations-list',
      'nav[aria-label*="conversation" i]'
    ],
    conversationItem: [
      'a[data-e2e-conversation]',
      'mws-conversation-list-item',
      'a[href*="/web/conversations/"]:not([href$="/new"])'
    ],
    conversationLink: ['a[href*="/web/conversations/"]'],
    conversationName: ['[data-e2e-conversation-name]', '.name', 'h2', 'h3'],
    conversationSnippet: ['[data-e2e-conversation-snippet]', 'mws-conversation-snippet', '.snippet-text'],
    conversationUnread: ['[data-e2e-is-unread="true"]', '.unread', 'a.unread']
  };

  var CONDITION_TYPES = {
    name_contains: { label: 'Name contains', value: true },
    name_equals: { label: 'Name equals', value: true },
    name_regex: { label: 'Name matches regex', value: true },
    snippet_contains: { label: 'Snippet contains', value: true },
    snippet_regex: { label: 'Snippet matches regex', value: true },
    name_is_phone: { label: 'Name looks like phone number / short code', value: false },
    unread: { label: 'Is unread', value: false }
  };

  var warned = {};
  function warnOnce(key, msg) {
    if (warned[key]) return;
    warned[key] = true;
    try { console.warn(LOG + ' ' + msg); } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // 2. Data model (pure)
  // ---------------------------------------------------------------------------
  function uid(prefix) {
    return prefix + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);
  }

  function defaultSettings() {
    return { version: SCHEMA_VERSION, folders: [], rules: [], assignments: {}, ui: { currentFolder: 'all' } };
  }

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  function normalizeColor(c, fallback) {
    if (typeof c === 'string') {
      var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c.trim());
      if (m) {
        var hex = m[1].toLowerCase();
        if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
        return '#' + hex;
      }
    }
    return fallback === undefined ? null : fallback;
  }

  function str(v, max) {
    return typeof v === 'string' ? v.slice(0, max) : '';
  }

  // Upgrade older schema versions to the current one. Throws on versions newer than we understand.
  function migrate(input) {
    var o = input;
    var v = typeof o.version === 'number' ? o.version : 0;
    if (v > SCHEMA_VERSION) {
      throw new Error('Settings were written by a newer version (schema ' + v + '; this build supports ' + SCHEMA_VERSION + ').');
    }
    // v0 (no version field) and v1 share a structure; future migrations chain here:
    // if (v < 2) { ...; v = 2; }
    o.version = SCHEMA_VERSION;
    return o;
  }

  // Validate + fill defaults. Never trusts shape of input (storage or imported JSON). Throws only on
  // unsupported (newer) schema; everything else is coerced.
  function normalizeSettings(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return defaultSettings();
    var src = migrate(input);
    var out = defaultSettings();

    var seen = {};
    (Array.isArray(src.folders) ? src.folders : []).slice(0, 200).forEach(function (f, i) {
      if (!f || typeof f !== 'object') return;
      var name = str(f.name, 60).trim();
      if (!name) return;
      var id = str(f.id, 40);
      if (!id || seen[id] || UNSAFE_KEYS[id] || id === NONE_FOLDER || id === 'all' || id === 'unfiled') id = uid('f_');
      seen[id] = true;
      out.folders.push({ id: id, name: name, color: normalizeColor(f.color, DEFAULT_COLORS[i % DEFAULT_COLORS.length]) });
    });

    var rseen = {};
    (Array.isArray(src.rules) ? src.rules : []).slice(0, 500).forEach(function (r) {
      if (!r || typeof r !== 'object') return;
      var id = str(r.id, 40);
      if (!id || rseen[id]) id = uid('r_');
      rseen[id] = true;
      var conds = [];
      (Array.isArray(r.conditions) ? r.conditions : []).slice(0, 30).forEach(function (c) {
        if (!c || typeof c !== 'object' || !CONDITION_TYPES[c.type]) return;
        conds.push({ type: c.type, value: str(c.value, 200), negate: c.negate === true });
      });
      var a = r.actions && typeof r.actions === 'object' ? r.actions : {};
      out.rules.push({
        id: id,
        name: str(r.name, 80),
        enabled: r.enabled !== false,
        match: r.match === 'any' ? 'any' : 'all',
        conditions: conds,
        actions: {
          folder: typeof a.folder === 'string' && seen[a.folder] ? a.folder : null,
          highlight: normalizeColor(a.highlight, null),
          pin: a.pin === true,
          mute: a.mute === true
        },
        continue: r.continue === true
      });
    });

    var asg = src.assignments && typeof src.assignments === 'object' && !Array.isArray(src.assignments) ? src.assignments : {};
    Object.keys(asg).slice(0, 20000).forEach(function (k) {
      if (UNSAFE_KEYS[k]) return;
      var a = asg[k];
      if (!a || typeof a !== 'object') return;
      var fid = str(a.folderId, 40);
      if (fid !== NONE_FOLDER && !seen[fid]) return;
      out.assignments[k] = { folderId: fid, label: str(a.label, 120) };
    });

    var cf = src.ui && typeof src.ui.currentFolder === 'string' ? src.ui.currentFolder : 'all';
    out.ui.currentFolder = cf === 'all' || cf === 'unfiled' || seen[cf] ? cf : 'all';
    return out;
  }

  function exportJson(settings) {
    return JSON.stringify(normalizeSettings(clone(settings)), null, 2);
  }

  // Parse + validate imported text. Throws Error with a user-readable message.
  function importJson(text) {
    var parsed;
    try { parsed = JSON.parse(text); } catch (e) { throw new Error('Not valid JSON: ' + e.message); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected a JSON object with folders/rules/assignments.');
    return normalizeSettings(parsed);
  }

  function addFolder(settings, name, color) {
    var n = str(name, 60).trim();
    if (!n) throw new Error('Folder name required');
    var f = { id: uid('f_'), name: n, color: normalizeColor(color, DEFAULT_COLORS[settings.folders.length % DEFAULT_COLORS.length]) };
    settings.folders.push(f);
    return f;
  }

  function removeFolder(settings, folderId) {
    settings.folders = settings.folders.filter(function (f) { return f.id !== folderId; });
    Object.keys(settings.assignments).forEach(function (k) {
      if (settings.assignments[k].folderId === folderId) delete settings.assignments[k];
    });
    settings.rules.forEach(function (r) { if (r.actions.folder === folderId) r.actions.folder = null; });
    if (settings.ui.currentFolder === folderId) settings.ui.currentFolder = 'all';
    return settings;
  }

  // folderId: a folder id, NONE_FOLDER (keep unfiled, overriding rules) or null (clear: rules apply again).
  function setAssignment(settings, conversationId, label, folderId) {
    if (!conversationId || UNSAFE_KEYS[conversationId]) return settings;
    if (folderId === null || folderId === undefined) {
      delete settings.assignments[conversationId];
      return settings;
    }
    var ok = folderId === NONE_FOLDER || settings.folders.some(function (f) { return f.id === folderId; });
    if (!ok) throw new Error('Unknown folder ' + folderId);
    settings.assignments[conversationId] = { folderId: folderId, label: str(label, 120) };
    return settings;
  }

  function moveItem(list, index, delta) {
    var j = index + delta;
    if (index < 0 || index >= list.length || j < 0 || j >= list.length) return list;
    var t = list[index]; list[index] = list[j]; list[j] = t;
    return list;
  }

  function newRule() {
    return {
      id: uid('r_'), name: 'New rule', enabled: true, match: 'all',
      conditions: [{ type: 'name_contains', value: '', negate: false }],
      actions: { folder: null, highlight: null, pin: false, mute: false },
      continue: false
    };
  }

  // ---------------------------------------------------------------------------
  // 3. Rule engine (pure)
  // ---------------------------------------------------------------------------
  var regexCache = {};
  function getRegex(pattern) {
    if (Object.prototype.hasOwnProperty.call(regexCache, pattern)) return regexCache[pattern];
    var re = null;
    if (typeof pattern === 'string' && pattern.length > 0 && pattern.length <= 200) {
      try { re = new RegExp(pattern, 'i'); } catch (e) { re = null; }
    }
    regexCache[pattern] = re;
    return re;
  }

  // 4-15 digits with only phone punctuation: "+1 (615) 555-1212", "555-1212", "72975" (short code).
  function looksLikePhone(name) {
    if (typeof name !== 'string') return false;
    var s = name.trim();
    if (!/^\+?[\d\s().-]+$/.test(s)) return false;
    var digits = s.replace(/\D/g, '');
    return digits.length >= 4 && digits.length <= 15;
  }

  function lc(s) { return String(s || '').toLowerCase(); }

  // convo: { id, name, snippet, unread }
  function conditionMatches(cond, convo) {
    var v = cond.value || '';
    var r;
    switch (cond.type) {
      case 'name_contains': r = v !== '' && lc(convo.name).indexOf(lc(v)) !== -1; break;
      case 'name_equals': r = v !== '' && lc(convo.name).trim() === lc(v).trim(); break;
      case 'name_regex': { var a = getRegex(v); r = !!a && a.test(convo.name || ''); break; }
      case 'snippet_contains': r = v !== '' && lc(convo.snippet).indexOf(lc(v)) !== -1; break;
      case 'snippet_regex': { var b = getRegex(v); r = !!b && b.test(convo.snippet || ''); break; }
      case 'name_is_phone': r = looksLikePhone(convo.name); break;
      case 'unread': r = convo.unread === true; break;
      default: r = false;
    }
    return cond.negate === true ? !r : r;
  }

  function ruleMatches(rule, convo) {
    if (!rule.enabled || !rule.conditions || rule.conditions.length === 0) return false;
    return rule.match === 'any'
      ? rule.conditions.some(function (c) { return conditionMatches(c, convo); })
      : rule.conditions.every(function (c) { return conditionMatches(c, convo); });
  }

  // First matching rule wins unless it is marked "continue", in which case later matching rules may
  // fill actions not yet set (folder/highlight: first set wins; pin/mute: any rule can turn on).
  function evaluateRules(rules, convo) {
    var out = { folderId: null, highlight: null, pin: false, mute: false, matched: [] };
    for (var i = 0; i < rules.length; i++) {
      var rule = rules[i];
      if (!ruleMatches(rule, convo)) continue;
      out.matched.push(rule.id);
      var a = rule.actions || {};
      if (out.folderId === null && a.folder) out.folderId = a.folder;
      if (out.highlight === null && a.highlight) out.highlight = a.highlight;
      if (a.pin) out.pin = true;
      if (a.mute) out.mute = true;
      if (!rule.continue) break;
    }
    return out;
  }

  // Manual assignment beats rules for the folder; highlight/pin/mute always come from rules.
  function classify(settings, convo) {
    var res = evaluateRules(settings.rules, convo);
    var manual = convo.id && Object.prototype.hasOwnProperty.call(settings.assignments, convo.id) ? settings.assignments[convo.id] : null;
    var folderId = res.folderId;
    var source = folderId ? 'rule' : null;
    if (manual) {
      folderId = manual.folderId === NONE_FOLDER ? null : manual.folderId;
      source = 'manual';
    }
    return { folderId: folderId, source: source, highlight: res.highlight, pin: res.pin, mute: res.mute, matched: res.matched };
  }

  function matchesSearch(convo, query) {
    var q = lc(query).trim();
    if (!q) return true;
    var hay = lc(convo.name) + '\n' + lc(convo.snippet);
    return q.split(/\s+/).every(function (t) { return hay.indexOf(t) !== -1; });
  }

  function matchesFolderFilter(selection, folderId) {
    if (selection === 'all') return true;
    if (selection === 'unfiled') return !folderId;
    return folderId === selection;
  }

  // ---------------------------------------------------------------------------
  // 4. Storage adapter interface
  //   adapter = {
  //     get(key)        -> Promise<any|undefined>
  //     set(key, value) -> Promise<void>
  //     onChange(cb)    -> optional; cb() is called when another context changed the data
  //   }
  // ---------------------------------------------------------------------------
  function loadSettings(storage) {
    return Promise.resolve(storage.get(STORAGE_KEY)).then(function (v) {
      try { return normalizeSettings(v); } catch (e) {
        warnOnce('badstore', 'Stored settings unusable (' + e.message + '); using defaults. Not overwriting until you save.');
        return defaultSettings();
      }
    }, function (e) {
      warnOnce('loadfail', 'Could not read storage: ' + (e && e.message));
      return defaultSettings();
    });
  }

  function saveSettings(storage, settings) {
    return Promise.resolve(storage.set(STORAGE_KEY, normalizeSettings(clone(settings))));
  }

  // ---------------------------------------------------------------------------
  // 5. DOM layer (browser only; nothing below runs at load time)
  // ---------------------------------------------------------------------------
  function qa(rootEl, sels) {
    for (var i = 0; i < sels.length; i++) {
      try {
        var list = Array.prototype.slice.call(rootEl.querySelectorAll(sels[i]));
        if (list.length) return list;
      } catch (e) { /* bad selector: try next */ }
    }
    return [];
  }
  function q1(rootEl, sels) {
    for (var i = 0; i < sels.length; i++) {
      try { var e = rootEl.querySelector(sels[i]); if (e) return e; } catch (err) { /* next */ }
    }
    return null;
  }
  function txt(el) { return el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : ''; }
  function matchesAny(el, sels) {
    for (var i = 0; i < sels.length; i++) { try { if (el.matches(sels[i]) || el.querySelector(sels[i])) return true; } catch (e) { /* next */ } }
    return false;
  }

  function isOurs(node) {
    var el = node && node.nodeType === 1 ? node : node && node.parentElement;
    return !!(el && el.closest && el.closest('.gmm-ours'));
  }

  function h(tag, props) {
    var el = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        var v = props[k];
        if (v === undefined || v === null || v === false) return;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k.indexOf('on') === 0 && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') el[k] = v;
        else el.setAttribute(k, v === true ? '' : String(v));
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var kid = arguments[i];
      if (kid === null || kid === undefined || kid === false) continue;
      el.appendChild(typeof kid === 'string' ? document.createTextNode(kid) : kid);
    }
    return el;
  }

  function parseRgb(s) {
    var m = /rgba?\(\s*(\d+)[ ,]+(\d+)[ ,]+(\d+)(?:[ ,/]+([\d.]+))?/.exec(s || '');
    return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null;
  }
  function detectTheme() {
    try {
      var els = [document.body, document.documentElement];
      for (var i = 0; i < els.length; i++) {
        if (!els[i]) continue;
        var c = parseRgb(getComputedStyle(els[i]).backgroundColor);
        if (c && c.a > 0.5) return (0.299 * c.r + 0.587 * c.g + 0.114 * c.b) < 128 ? 'dark' : 'light';
      }
      return root.matchMedia && root.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } catch (e) { return 'light'; }
  }

  // The "row" is the outermost ancestor (inside the list) that still holds exactly one conversation,
  // so hiding or ordering it moves the whole entry whether Google wraps items in host elements or not.
  // Verified live 2026-12-02: all items share one wrapper under the list nav, so "direct child of the
  // list" is wrong; stop climbing as soon as the parent holds a second conversation.
  function rowOf(item, list) {
    var r = item;
    if (!list || !list.contains(item)) return r;
    while (r.parentElement && r.parentElement !== list && list.contains(r.parentElement)
      && qa(r.parentElement, SELECTORS.conversationItem).length <= 1) r = r.parentElement;
    return r;
  }

  // Mirrors EXTRACT_CONVERSATIONS in src/browser.mjs.
  function readRows(doc) {
    var list = q1(doc, SELECTORS.conversationList);
    var items = qa(doc, SELECTORS.conversationItem);
    var rows = [];
    items.forEach(function (it) {
      if (isOurs(it)) return;
      var a = it.matches('a') ? it : q1(it, SELECTORS.conversationLink);
      var href = a ? a.getAttribute('href') || '' : '';
      var m = /\/conversations\/([^/?#]+)/.exec(href);
      if (!m) return;
      var id;
      try { id = decodeURIComponent(m[1]); } catch (e) { id = m[1]; }
      if (id === 'new') return;
      var unread = matchesAny(it, SELECTORS.conversationUnread) || (a ? matchesAny(a, SELECTORS.conversationUnread) : false)
        || /\bunread\b/i.test((a && a.getAttribute('aria-label')) || '');
      rows.push({
        id: id,
        name: txt(q1(it, SELECTORS.conversationName)),
        snippet: txt(q1(it, SELECTORS.conversationSnippet)),
        unread: unread,
        item: it,
        row: rowOf(it, list)
      });
    });
    return { list: list, rows: rows };
  }

  // ----- the running app -----
  function start(storage, opts) {
    opts = opts || {};
    if (typeof document === 'undefined' || root.__gmmStarted) return;
    try { if (root.top !== root.self) return; } catch (e) { return; }
    root.__gmmStarted = true;

    var settings = defaultSettings();
    var search = '';
    var everFound = false;
    var refreshing = false;
    var timer = null;
    var saveTimer = null;
    var lastWritten = '';
    var bar = null, tabsBox = null, searchInput = null, barSig = '';
    var menuEl = null;
    var observer = null;

    function folderById(id) {
      for (var i = 0; i < settings.folders.length; i++) if (settings.folders[i].id === id) return settings.folders[i];
      return null;
    }

    function scheduleSave() {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(function () {
        lastWritten = JSON.stringify(settings);
        saveSettings(storage, settings).catch(function (e) { warnOnce('savefail', 'Could not save settings: ' + (e && e.message)); });
      }, 300);
    }

    function schedule() {
      clearTimeout(timer);
      timer = setTimeout(refresh, 150);
    }

    function observe() {
      if (observer && document.body) observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    }

    function onMutations(records) {
      for (var i = 0; i < records.length; i++) {
        var r = records[i];
        if (isOurs(r.target)) continue;
        var all = Array.prototype.slice.call(r.addedNodes).concat(Array.prototype.slice.call(r.removedNodes));
        if (all.length && all.every(isOurs)) continue;
        schedule();
        return;
      }
    }

    // ----- decoration of a single row -----
    function clearDecor(row) {
      row.classList.remove('gmm-hidden', 'gmm-hl', 'gmm-pin', 'gmm-mute');
      row.style.removeProperty('--gmm-hl');
    }

    function ensureCtl(rec) {
      var row = rec.row;
      var ctl = null;
      for (var i = 0; i < row.children.length; i++) {
        if (row.children[i].classList.contains('gmm-ctl')) { ctl = row.children[i]; break; }
      }
      if (!ctl) {
        var chip = h('span', { class: 'gmm-chip gmm-ours' });
        var btn = h('button', { type: 'button', class: 'gmm-assign gmm-ours', title: 'Move to folder (or Shift+right-click the row)', 'aria-label': 'Move to folder', text: '▾' });
        ctl = h('span', { class: 'gmm-ctl gmm-ours' }, chip, btn);
        var stop = function (e) { e.stopPropagation(); };
        btn.addEventListener('mousedown', stop);
        btn.addEventListener('pointerdown', stop);
        btn.addEventListener('mouseup', stop);
        btn.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          if (ctl._rec) openAssignMenu(ctl._rec, btn.getBoundingClientRect());
        });
        row.appendChild(ctl);
      }
      ctl._rec = rec;
      var chipEl = ctl.firstChild;
      var f = rec.folderId ? folderById(rec.folderId) : null;
      if (f) {
        chipEl.textContent = f.name;
        chipEl.style.setProperty('--gmm-color', f.color);
        chipEl.classList.add('gmm-on');
      } else {
        chipEl.textContent = '';
        chipEl.classList.remove('gmm-on');
      }
    }

    function removeStaleCtls(keepRows) {
      var all = document.querySelectorAll('.gmm-ctl');
      for (var i = 0; i < all.length; i++) {
        if (keepRows.indexOf(all[i].parentElement) === -1) all[i].remove();
      }
    }

    // ----- folder bar -----
    function ensureBar(list, rows) {
      if (!bar) {
        tabsBox = h('div', { class: 'gmm-tabs' });
        searchInput = h('input', { type: 'search', class: 'gmm-search', placeholder: 'Filter name or text', 'aria-label': 'Filter conversations' });
        ['keydown', 'keyup', 'keypress'].forEach(function (ev) { searchInput.addEventListener(ev, function (e) { e.stopPropagation(); }); });
        searchInput.addEventListener('input', function () { search = searchInput.value; schedule(); });
        var gear = h('button', { type: 'button', class: 'gmm-gear', title: 'Manage folders and rules', 'aria-label': 'Manage folders and rules', text: '⚙' });
        gear.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); openManagerOverlay(); });
        bar = h('div', { class: 'gmm-bar gmm-ours' }, tabsBox, h('div', { class: 'gmm-searchrow' }, searchInput, gear));
        barSig = '';
      }
      bar.setAttribute('data-gmm-theme', detectTheme());
      var anchor = list || (rows.length ? rows[0].row.parentElement : null);
      if (anchor && anchor.parentNode && (bar.parentNode !== anchor.parentNode || bar.nextSibling !== anchor)) {
        anchor.parentNode.insertBefore(bar, anchor);
      }
    }

    function renderTabs(counts) {
      var sel = settings.ui.currentFolder;
      var sig = sel + '|' + counts.all + '|' + counts.unfiled + '|' + settings.folders.map(function (f) { return f.id + f.name + f.color + (counts[f.id] || 0); }).join(',');
      if (sig === barSig) return;
      barSig = sig;
      while (tabsBox.firstChild) tabsBox.removeChild(tabsBox.firstChild);
      function tab(id, label, count, color) {
        var b = h('button', { type: 'button', class: 'gmm-tab', 'aria-pressed': sel === id ? 'true' : 'false' },
          color ? h('span', { class: 'gmm-dot', style: '--gmm-color:' + color }) : null,
          h('span', { text: label }), h('span', { class: 'gmm-count', text: String(count) }));
        b.addEventListener('click', function (e) {
          e.preventDefault(); e.stopPropagation();
          settings.ui.currentFolder = id;
          scheduleSave();
          refresh();
        });
        tabsBox.appendChild(b);
      }
      tab('all', 'All', counts.all);
      settings.folders.forEach(function (f) { tab(f.id, f.name, counts[f.id] || 0, f.color); });
      tab('unfiled', 'Unfiled', counts.unfiled);
    }

    // ----- assign menu (our own element; never Google's menus) -----
    function closeMenu() {
      if (menuEl) { menuEl.remove(); menuEl = null; }
      document.removeEventListener('mousedown', onDocDown, true);
      document.removeEventListener('keydown', onDocKey, true);
    }
    function onDocDown(e) { if (menuEl && !menuEl.contains(e.target)) closeMenu(); }
    function onDocKey(e) { if (e.key === 'Escape') closeMenu(); }

    function openAssignMenu(rec, rect) {
      closeMenu();
      var cur = rec.folderId;
      function choose(folderId) {
        try {
          setAssignment(settings, rec.id, rec.name, folderId);
        } catch (e) { warnOnce('assignfail', e.message); }
        closeMenu();
        scheduleSave();
        refresh();
      }
      var items = settings.folders.map(function (f) {
        var b = h('button', { type: 'button', class: 'gmm-menuitem', role: 'menuitem' },
          h('span', { class: 'gmm-dot', style: '--gmm-color:' + f.color }), h('span', { text: f.name + (cur === f.id ? '  ✓' : '') }));
        b.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); choose(f.id); });
        return b;
      });
      if (!items.length) items.push(h('div', { class: 'gmm-menunote', text: 'No folders yet. Use the gear to create some.' }));
      var keep = h('button', { type: 'button', class: 'gmm-menuitem', role: 'menuitem', text: 'Keep unfiled (ignore rules)' });
      keep.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); choose(NONE_FOLDER); });
      var clear = h('button', { type: 'button', class: 'gmm-menuitem', role: 'menuitem', text: 'Clear manual choice (rules decide)' });
      clear.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); choose(null); });
      menuEl = h('div', { class: 'gmm-menu gmm-ours', role: 'menu', 'data-gmm-theme': detectTheme() },
        h('div', { class: 'gmm-menutitle', text: rec.name || rec.id }), items, h('hr', { class: 'gmm-sep' }), keep, clear);
      document.body.appendChild(menuEl);
      var top = Math.min(rect.bottom + 2, Math.max(0, root.innerHeight - menuEl.offsetHeight - 8));
      var left = Math.min(rect.left, Math.max(0, root.innerWidth - menuEl.offsetWidth - 8));
      menuEl.style.top = top + 'px';
      menuEl.style.left = left + 'px';
      document.addEventListener('mousedown', onDocDown, true);
      document.addEventListener('keydown', onDocKey, true);
    }

    // Shift + right-click on a row opens our menu (plain right-click is left to the page).
    document.addEventListener('contextmenu', function (e) {
      if (!e.shiftKey || !e.target || !e.target.closest) return;
      var rowEl = e.target.closest('.gmm-row');
      if (!rowEl) return;
      var ctl = null;
      for (var i = 0; i < rowEl.children.length; i++) if (rowEl.children[i].classList.contains('gmm-ctl')) ctl = rowEl.children[i];
      if (!ctl || !ctl._rec) return;
      e.preventDefault();
      openAssignMenu(ctl._rec, { bottom: e.clientY, left: e.clientX });
    }, true);

    // ----- manager overlay -----
    function openManagerOverlay() {
      if (document.querySelector('.gmm-overlay')) return;
      var overlay = h('div', { class: 'gmm-overlay gmm-ours', 'data-gmm-theme': detectTheme() });
      var box = h('div', { class: 'gmm-overlaybox' });
      var close = h('button', { type: 'button', class: 'gmm-btn gmm-closebtn', text: 'Close' });
      close.addEventListener('click', function () { overlay.remove(); });
      overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) overlay.remove(); });
      ['keydown', 'keyup', 'keypress'].forEach(function (ev) { overlay.addEventListener(ev, function (e) { e.stopPropagation(); }); });
      overlay.appendChild(box);
      box.appendChild(close);
      document.body.appendChild(overlay);
      mountManager(box, storage, {
        onSaved: function (s) { settings = s; lastWritten = JSON.stringify(s); barSig = ''; refresh(); }
      });
    }

    // ----- main pass -----
    function refresh() {
      if (refreshing) return;
      refreshing = true;
      if (observer) observer.disconnect(); // our own DOM edits must not retrigger us
      try {
        var res = readRows(document);
        var rows = res.rows;
        if (!rows.length) {
          // Keep an existing bar (list may be momentarily empty during re-render); nothing else to do.
          return;
        }
        everFound = true;
        var counts = { all: 0, unfiled: 0 };
        var parents = [];
        var anyPinned = false;
        var changedLabel = false;
        var sel = settings.ui.currentFolder;
        if (sel !== 'all' && sel !== 'unfiled' && !folderById(sel)) { sel = settings.ui.currentFolder = 'all'; }

        rows.forEach(function (rec) {
          var c = classify(settings, rec);
          rec.folderId = c.folderId;
          counts.all++;
          if (c.folderId) counts[c.folderId] = (counts[c.folderId] || 0) + 1; else counts.unfiled++;
          var asg = settings.assignments[rec.id];
          if (asg && rec.name && asg.label !== rec.name.slice(0, 120)) { asg.label = rec.name.slice(0, 120); changedLabel = true; }

          var row = rec.row;
          clearDecor(row);
          row.classList.add('gmm-row');
          var visible = matchesFolderFilter(sel, c.folderId) && matchesSearch(rec, search);
          if (!visible) row.classList.add('gmm-hidden');
          if (c.highlight) { row.classList.add('gmm-hl'); row.style.setProperty('--gmm-hl', c.highlight); }
          if (c.pin) { row.classList.add('gmm-pin'); anyPinned = true; }
          if (c.mute) row.classList.add('gmm-mute');
          if (row.parentElement && parents.indexOf(row.parentElement) === -1) parents.push(row.parentElement);
          ensureCtl(rec);
        });

        // CSS "order" only works inside a flex/grid parent; make the parent a column flexbox only while
        // something is pinned so we don't alter Google's layout otherwise.
        var prev = document.querySelectorAll('.gmm-flexparent');
        for (var i = 0; i < prev.length; i++) if (!anyPinned || parents.indexOf(prev[i]) === -1) prev[i].classList.remove('gmm-flexparent');
        if (anyPinned) parents.forEach(function (p) { p.classList.add('gmm-flexparent'); });

        removeStaleCtls(rows.map(function (r) { return r.row; }));
        if (!res.list) warnOnce('nolist', 'Conversation list container not found (SELECTORS.conversationList); placing the folder bar next to the rows instead.');
        ensureBar(res.list, rows);
        renderTabs(counts);
        if (changedLabel) scheduleSave();
      } catch (e) {
        warnOnce('refresh', 'Unexpected error while updating the list: ' + (e && e.message));
      } finally {
        observe();
        refreshing = false;
      }
    }

    observer = new MutationObserver(onMutations);

    loadSettings(storage).then(function (s) {
      settings = s;
      lastWritten = JSON.stringify(s);
      observe();
      refresh();
      if (typeof storage.onChange === 'function') {
        storage.onChange(function () {
          loadSettings(storage).then(function (n) {
            if (JSON.stringify(n) === lastWritten) return;
            settings = n; lastWritten = JSON.stringify(n); barSig = ''; schedule();
          });
        });
      }
    });

    setTimeout(function () {
      if (!everFound) warnOnce('norows', 'No conversation rows found after 20s (SELECTORS.conversationItem). Are you on the conversation list? Google may have changed its DOM.');
    }, 20000);
  }

  // ----- manager UI (shared by the in-page overlay and the extension options page) -----
  function mountManager(container, storage, opts) {
    opts = opts || {};
    var draft = defaultSettings();
    var tab = 'folders';
    var dirty = false;
    var status = '';
    var panel = h('div', { class: 'gmm-panel gmm-ours', 'data-gmm-theme': detectTheme() });
    container.appendChild(panel);

    function setDirty(v, msg) { dirty = v; status = msg || (v ? 'Unsaved changes' : ''); var s = panel.querySelector('.gmm-status'); if (s) s.textContent = status; }

    function counts() {
      var c = {};
      Object.keys(draft.assignments).forEach(function (k) { var f = draft.assignments[k].folderId; c[f] = (c[f] || 0) + 1; });
      return c;
    }

    function input(value, onInput, attrs) {
      var el = h('input', Object.assign({ type: 'text', value: value }, attrs || {}));
      el.addEventListener('input', function () { onInput(el.value); setDirty(true); });
      return el;
    }
    function checkbox(checked, label, onChange) {
      var el = h('input', { type: 'checkbox', checked: !!checked });
      el.addEventListener('change', function () { onChange(el.checked); setDirty(true); });
      return h('label', { class: 'gmm-check' }, el, ' ' + label);
    }
    function select(options, value, onChange) {
      var el = h('select', null);
      options.forEach(function (o) { el.appendChild(h('option', { value: o[0], text: o[1], selected: o[0] === value })); });
      el.addEventListener('change', function () { onChange(el.value); setDirty(true); });
      return el;
    }
    function button(label, onClick, cls) {
      var b = h('button', { type: 'button', class: 'gmm-btn ' + (cls || ''), text: label });
      b.addEventListener('click', onClick);
      return b;
    }

    function renderFolders() {
      var c = counts();
      var wrap = h('div', { class: 'gmm-section' });
      wrap.appendChild(h('p', { class: 'gmm-hint', text: 'Folders are labels stored locally in this browser. Assign a conversation with the ▾ control on its row (or Shift+right-click), or with rules.' }));
      draft.folders.forEach(function (f, i) {
        var color = h('input', { type: 'color', value: f.color });
        color.addEventListener('input', function () { f.color = color.value; setDirty(true); });
        wrap.appendChild(h('div', { class: 'gmm-line' },
          color,
          input(f.name, function (v) { f.name = v; }, { maxlength: 60, 'aria-label': 'Folder name' }),
          h('span', { class: 'gmm-muted', text: (c[f.id] || 0) + ' assigned' }),
          button('↑', function () { moveItem(draft.folders, i, -1); setDirty(true); render(); }, 'gmm-small'),
          button('↓', function () { moveItem(draft.folders, i, 1); setDirty(true); render(); }, 'gmm-small'),
          button('Delete', function () {
            if (root.confirm && !root.confirm('Delete folder "' + f.name + '"? Conversations in it become unfiled. (Nothing in Google Messages is touched.)')) return;
            removeFolder(draft, f.id); setDirty(true); render();
          }, 'gmm-small gmm-danger')));
      });
      wrap.appendChild(button('Add folder', function () {
        addFolder(draft, 'New folder'); setDirty(true); render();
      }));
      return wrap;
    }

    function renderRule(rule, i) {
      var folderOpts = [['', '(no folder change)']].concat(draft.folders.map(function (f) { return [f.id, f.name || '(unnamed)']; }));
      var card = h('div', { class: 'gmm-rule' });
      card.appendChild(h('div', { class: 'gmm-line' },
        checkbox(rule.enabled, 'Enabled', function (v) { rule.enabled = v; }),
        input(rule.name, function (v) { rule.name = v; }, { maxlength: 80, placeholder: 'Rule name', 'aria-label': 'Rule name' }),
        button('↑', function () { moveItem(draft.rules, i, -1); setDirty(true); render(); }, 'gmm-small'),
        button('↓', function () { moveItem(draft.rules, i, 1); setDirty(true); render(); }, 'gmm-small'),
        button('Delete', function () { draft.rules.splice(i, 1); setDirty(true); render(); }, 'gmm-small gmm-danger')));

      card.appendChild(h('div', { class: 'gmm-line' }, 'Match ',
        select([['all', 'ALL'], ['any', 'ANY']], rule.match, function (v) { rule.match = v; }), ' of these conditions:'));
      rule.conditions.forEach(function (cond, ci) {
        var typeOpts = Object.keys(CONDITION_TYPES).map(function (k) { return [k, CONDITION_TYPES[k].label]; });
        var line = h('div', { class: 'gmm-line gmm-cond' },
          checkbox(cond.negate, 'NOT', function (v) { cond.negate = v; }),
          select(typeOpts, cond.type, function (v) { cond.type = v; render(); }));
        if (CONDITION_TYPES[cond.type].value) {
          line.appendChild(input(cond.value, function (v) { cond.value = v; }, { maxlength: 200, placeholder: /regex/.test(cond.type) ? 'regular expression (case-insensitive)' : 'text', 'aria-label': 'Condition value' }));
        }
        line.appendChild(button('Remove', function () { rule.conditions.splice(ci, 1); setDirty(true); render(); }, 'gmm-small'));
        card.appendChild(line);
      });
      card.appendChild(button('Add condition', function () { rule.conditions.push({ type: 'name_contains', value: '', negate: false }); setDirty(true); render(); }, 'gmm-small'));

      var hl = h('input', { type: 'color', value: rule.actions.highlight || '#fbbc04' });
      hl.addEventListener('input', function () { if (rule.actions.highlight !== null) { rule.actions.highlight = hl.value; setDirty(true); } });
      card.appendChild(h('div', { class: 'gmm-line' }, 'Then: move to ',
        select(folderOpts, rule.actions.folder || '', function (v) { rule.actions.folder = v || null; }),
        checkbox(rule.actions.highlight !== null, 'highlight', function (v) { rule.actions.highlight = v ? hl.value : null; }), hl,
        checkbox(rule.actions.pin, 'pin to top', function (v) { rule.actions.pin = v; }),
        checkbox(rule.actions.mute, 'dim (mute visually)', function (v) { rule.actions.mute = v; }),
        checkbox(rule.continue, 'continue to later rules', function (v) { rule.continue = v; })));
      return card;
    }

    function renderRules() {
      var wrap = h('div', { class: 'gmm-section' });
      wrap.appendChild(h('p', { class: 'gmm-hint', text: 'Rules run top to bottom. The first matching rule wins unless it is marked "continue". A folder you picked by hand always beats rules. Rules only change how the list looks here; they never touch your Google Messages account.' }));
      draft.rules.forEach(function (r, i) { wrap.appendChild(renderRule(r, i)); });
      wrap.appendChild(button('Add rule', function () { draft.rules.push(newRule()); setDirty(true); render(); }));
      return wrap;
    }

    function renderIO() {
      var wrap = h('div', { class: 'gmm-section' });
      var out = h('textarea', { class: 'gmm-json', readonly: true, rows: 10, 'aria-label': 'Exported settings JSON' });
      out.value = exportJson(draft);
      var msg = h('div', { class: 'gmm-muted' });
      var inp = h('textarea', { class: 'gmm-json', rows: 8, placeholder: 'Paste exported JSON here', 'aria-label': 'JSON to import' });
      var file = h('input', { type: 'file', accept: 'application/json,.json' });
      file.addEventListener('change', function () {
        var f = file.files && file.files[0];
        if (!f) return;
        var fr = new FileReader();
        fr.onload = function () { inp.value = String(fr.result || ''); };
        fr.readAsText(f);
      });
      wrap.appendChild(h('h3', { text: 'Export (schema v' + SCHEMA_VERSION + ')' }));
      wrap.appendChild(out);
      wrap.appendChild(button('Copy to clipboard', function () {
        out.select();
        var p = root.navigator && navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText(out.value) : Promise.reject();
        p.then(function () { msg.textContent = 'Copied.'; }, function () { try { document.execCommand('copy'); msg.textContent = 'Copied.'; } catch (e) { msg.textContent = 'Select the text and copy it manually.'; } });
      }));
      wrap.appendChild(h('h3', { text: 'Import' }));
      wrap.appendChild(h('p', { class: 'gmm-hint', text: 'Importing replaces folders, rules and assignments in this editor. Press Save afterwards to keep them.' }));
      wrap.appendChild(file);
      wrap.appendChild(inp);
      wrap.appendChild(button('Import into editor', function () {
        try {
          draft = importJson(inp.value);
          setDirty(true, 'Imported - press Save to keep');
          tab = 'folders';
          render();
        } catch (e) { msg.textContent = 'Import failed: ' + e.message; }
      }));
      wrap.appendChild(msg);
      return wrap;
    }

    function render() {
      while (panel.firstChild) panel.removeChild(panel.firstChild);
      var tabs = [['folders', 'Folders'], ['rules', 'Rules'], ['io', 'Import / Export']];
      var nav = h('div', { class: 'gmm-navtabs' });
      tabs.forEach(function (t) {
        var b = h('button', { type: 'button', class: 'gmm-btn' + (tab === t[0] ? ' gmm-active' : ''), text: t[1] });
        b.addEventListener('click', function () { tab = t[0]; render(); });
        nav.appendChild(b);
      });
      var save = button('Save', function () {
        draft = normalizeSettings(draft);
        saveSettings(storage, draft).then(function () {
          setDirty(false, 'Saved');
          if (opts.onSaved) opts.onSaved(clone(draft));
          render();
        }, function (e) { setDirty(true, 'Save failed: ' + (e && e.message)); });
      }, 'gmm-primary');
      panel.appendChild(h('div', { class: 'gmm-head' }, h('strong', { text: 'Google Messages Manager' }), nav, save, h('span', { class: 'gmm-status', text: status })));
      panel.appendChild(tab === 'folders' ? renderFolders() : tab === 'rules' ? renderRules() : renderIO());
    }

    loadSettings(storage).then(function (s) { draft = s; render(); });
    return { render: render };
  }

  var api = {
    SCHEMA_VERSION: SCHEMA_VERSION, STORAGE_KEY: STORAGE_KEY, NONE_FOLDER: NONE_FOLDER, SELECTORS: SELECTORS,
    CONDITION_TYPES: CONDITION_TYPES,
    defaultSettings: defaultSettings, normalizeSettings: normalizeSettings, migrate: migrate,
    exportJson: exportJson, importJson: importJson,
    addFolder: addFolder, removeFolder: removeFolder, setAssignment: setAssignment, moveItem: moveItem, newRule: newRule,
    looksLikePhone: looksLikePhone, conditionMatches: conditionMatches, ruleMatches: ruleMatches,
    evaluateRules: evaluateRules, classify: classify, matchesSearch: matchesSearch, matchesFolderFilter: matchesFolderFilter,
    loadSettings: loadSettings, saveSettings: saveSettings,
    readRows: readRows, start: start, mountManager: mountManager
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.GMM = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
