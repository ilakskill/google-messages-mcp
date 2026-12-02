// Browser/session layer for Google Messages for Web.
// One persistent Chromium context, one page, every operation serialized through a single queue.
// Logging goes to stderr only: stdout is the MCP stdio transport.

import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// SELECTORS: the ONLY place DOM knowledge lives. Each entry is an ordered list
// of fallbacks; the first that matches wins. When Google changes the DOM, fix
// it here (run `npm run probe` to see which entries match the live page).
//
// Status: verified live on a paired session 2026-12-02 (headless msedge) unless tagged
// [UNVERIFIED]. Note: Angular host elements (mws-*) are display:inline wrappers around block
// children, so Playwright reports them not-visible; list the real <a>/<div> first when
// waitForAny (visibility) is used on an entry.
//
// Two kinds of lists:
//   css:  plain CSS, used inside page.evaluate (querySelectorAll). No :has-text.
//   pw:   Playwright locator syntax (may use :has-text / text=), used for clicks.
// ---------------------------------------------------------------------------
export const SELECTORS = {
  // --- unpaired landing (/web/welcome) --- [VERIFIED live 2026-12-01: only offers Google-account "Sign In", no QR]
  welcomeSignIn: { css: [
    '[data-e2e-welcome-page-sign-in-button]',
    'mw-welcome-page-container',
  ] },

  // --- pairing page (/web/authentication) --- [UNVERIFIED: route now redirects to /web/welcome]
  pairWithQrButton: { pw: [
    'button:has-text("Pair with QR code")',
    'a:has-text("Pair with QR code")',
    '[role="button"]:has-text("Pair with QR code")',
    'text=/pair with qr code/i',
  ] },
  qrCode: { css: [
    'mw-qr-code',
    '[data-e2e-qr-code]',
    'img[alt*="QR" i]',
    '.qr-code',
    'mw-authentication-container canvas',
    'canvas',
  ] },
  rememberToggle: { pw: [
    '[role="switch"][aria-label*="Remember" i]',
    'mat-slide-toggle:has-text("Remember") [role="switch"]',
    'mat-slide-toggle:has-text("Remember") button',
    'mat-slide-toggle:has-text("Remember") input',
    'label:has-text("Remember this computer") [role="switch"]',
    'label:has-text("Remember this computer") input',
  ] },

  // --- "open in another tab/window" dialog ---
  useHereButton: { pw: [
    'mat-dialog-container button:has-text("Use here")',
    '[role="dialog"] button:has-text("Use here")',
    'button:has-text("Use here")',
  ] },

  // --- signals that the app is paired and loaded --- [VERIFIED 2026-12-02]
  pairedMarker: { css: [
    'mws-conversations-list',
    'mws-conversation-list-item',
    '[data-e2e-start-button]',
    'a[href$="/web/conversations/new"]',
  ] },

  // --- conversation list --- [VERIFIED 2026-12-02]
  conversationList: { css: [
    'mws-conversations-list nav',
    'mws-conversations-list',
    'nav[aria-label*="conversation" i]',
  ] },
  conversationItem: { css: [
    'a[data-e2e-conversation]',
    'mws-conversation-list-item',
    'a[href*="/web/conversations/"]:not([href$="/new"])',
  ] },
  conversationLink: { css: [
    'a[href*="/web/conversations/"]',
  ] },
  conversationName: { css: [
    '[data-e2e-conversation-name]',
    '.name',
    'h2',
    'h3',
  ] },
  conversationSnippet: { css: [
    '[data-e2e-conversation-snippet]',
    'mws-conversation-snippet',
    '.snippet-text',
  ] },
  conversationTimestamp: { css: [
    'mws-relative-timestamp',
    '[data-e2e-conversation-timestamp]',
    '.timestamp',
  ] },
  // An item is unread if it (or its link) matches any of these.
  conversationUnread: { css: [
    '[data-e2e-is-unread="true"]',
    '.unread',
    'a.unread',
  ] },

  // --- open conversation / thread --- [VERIFIED 2026-12-02]
  conversationHeaderName: { css: [
    'mw-conversation-header [data-e2e-header-title] h2',
    'mw-conversation-header [data-e2e-header-title]',
    'mws-conversation-header [data-e2e-conversation-name]',
    'mws-conversation-header h2',
    'mws-conversation-header .title',
    '[data-e2e-header-title]',
  ] },
  messagesScroller: { css: [
    'mws-bottom-anchored',
    'mws-messages-list .content',
    'mws-messages-list',
    '[role="log"]',
  ] },
  messageWrapper: { css: [
    'mws-message-wrapper',
    '[data-e2e-message-wrapper]',
    '[msg-id]',
  ] },
  messageText: { css: [
    'mws-text-message-part .text-msg',
    '.text-msg-content',
    'mws-message-part-content',
    '[data-e2e-text-message-content]',
  ] },
  messageAriaHolder: { css: [
    'mws-text-message-part[aria-label]',
    'mws-message-part-content[aria-label]',
    '[aria-label]',
  ] },
  messageStatus: { css: [
    'mws-message-status',
    '[data-e2e-message-status]',
    '.status',
  ] },
  // Day / time separators in the thread ("Today 2:30 PM").
  threadTimestamp: { css: [
    'mws-tombstone-message-wrapper',
    'mws-relative-timestamp',
  ] },

  // --- compose / send --- [VERIFIED 2026-12-02: compose is a contenteditable div, not a textarea]
  composeInput: { pw: [
    '[data-e2e-message-input-box]',
    'textarea[data-e2e-message-input-box]',
    'mws-message-compose textarea',
    'textarea.input',
    'textarea[placeholder*="message" i]',
    '[contenteditable="true"][aria-label*="message" i]',
  ] },
  sendButton: { pw: [
    'button[data-e2e-send-text-button]',  // disabled while compose is empty
    'mws-message-send-button button',
    'button[aria-label^="Send" i]',
  ] },

  // --- start chat (new number) --- [VERIFIED 2026-12-02 for startChatButton/contactInput; sendToButton UNVERIFIED, Enter in contactInput is the documented way]
  startChatButton: { pw: [
    '[data-e2e-start-button]',
    'a[href$="/web/conversations/new"]',
    'a:has-text("Start chat")',
    'button:has-text("Start chat")',
  ] },
  contactInput: { pw: [
    'input[data-e2e-contact-input]',
    'mw-contact-chips-input input',
    'input[placeholder*="name, phone" i]',
    'input[aria-label*="phone number" i]',
  ] },
  sendToButton: { pw: [
    '[data-e2e-send-to-button]',
    'mw-contact-selector-button button',
    'button:has-text("Send to")',
  ] },

  // --- archive / unarchive --- [VERIFIED 2026-12-02 by reading the live DOM; the real Archive/Unarchive CLICK is UNVERIFIED]
  // Inbox: hover an item, three-dot button inside the item opens a mat-menu with Archive / Block & report spam /
  // Move to trash / Mute / Mark as unread. Only the Archive entry is ever clicked by this server.
  loadMoreConversations: { pw: [
    'mws-conversations-list button:has-text("Load more conversations")',
    'button:has-text("Load more conversations")',
  ] },
  conversationMenuButton: { css: [
    'button[data-e2e-conversation-list-item-menu]',
    'mws-conversation-list-item-menu button',
  ] },
  archiveMenuItem: { pw: [
    '[role="menuitem"][data-e2e-conversation-menu-archive]',
    '[data-e2e-conversation-menu-archive]',
    '.cdk-overlay-container [role="menuitem"]:text-is("Archive")',
  ] },
  // The archived list is NOT a route (/web/archived is a 404): drawer > "Archived" opens a modal dialog whose rows
  // carry no conversation id or link, only a name. Each row has its own Unarchive button; "Done" closes the dialog.
  mainMenuButton: { pw: [
    'button[data-e2e-branded-header-menu-button]',
    'button[aria-label="Main menu"]',
  ] },
  navArchived: { pw: [
    'button[data-e2e-nav-item]:text-is("Archived")',
    'button[data-e2e-nav-item]:has-text("Archived")',
  ] },
  archivedDialog: { css: [
    'mw-archived-conversations',
    '[data-e2e-archived-conversations]',
  ] },
  archivedItem: { css: [
    '[data-e2e-archived-conversation]',
    '.archived-conv',
  ] },
  archivedItemName: { css: [
    '[data-e2e-archived-conversation-name]',
    '.conv-name',
  ] },
  unarchiveButton: { css: [
    'button[data-e2e-unarchive-button]',
    'button.unarchive',
  ] },
  archivedDialogDone: { pw: [
    'mat-dialog-container button:has-text("Done")',
    '[role="dialog"] button:has-text("Done")',
  ] },
};

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
export const BASE_URL = 'https://messages.google.com';
export const DATA_DIR = path.join(os.homedir(), '.google-messages-mcp');
export const PROFILE_DIR = process.env.GMSG_PROFILE_DIR || path.join(DATA_DIR, 'profile');
export const QR_PATH = path.join(DATA_DIR, 'qr.png');
const DEFAULT_HEADLESS = process.env.GMSG_HEADLESS !== '0';
// chromium (Playwright's bundled build, default) | chrome (installed Google Chrome) | msedge.
// The profile is tied to the browser that created it: switching requires re-pairing.
export const BROWSER = (process.env.GMSG_BROWSER || 'chromium').toLowerCase();
const SIGNIN_WATCH = process.env.GMSG_SIGNIN_WATCH !== '0';
const AUTO_USE_HERE = process.env.GMSG_AUTO_USE_HERE !== '0';
const NAV_TIMEOUT = Number(process.env.GMSG_NAV_TIMEOUT_MS || 45000);

export function log(...args) {
  console.error('[gmsg]', new Date().toISOString(), ...args);
}

export class GmsgError extends Error {
  constructor(code, message, remedy) {
    super(message);
    this.code = code;
    this.remedy = remedy;
  }
}

// ---------------------------------------------------------------------------
// Single queue: every browser operation goes through run().
// ---------------------------------------------------------------------------
let chain = Promise.resolve();
export function run(fn) {
  const result = chain.then(() => fn());
  chain = result.catch(() => {}); // keep the queue alive after a failure
  return result;
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------
const state = {
  context: null,
  page: null,
  headless: null,
  lastError: null,
  lastEvent: null,
  launchedAt: null,
  signin: null, // manual sign-in window process, see startSignin()
};

export function setLastError(err) {
  state.lastError = err ? { code: err.code || 'ERROR', message: err.message, at: new Date().toISOString() } : null;
}

export function snapshot() {
  return {
    browser_up: !!state.context,
    headless: state.headless,
    page_url: state.page && !state.page.isClosed() ? state.page.url() : null,
    launched_at: state.launchedAt,
    browser: BROWSER,
    signin_window_open: signinRunning(),
    profile_dir: PROFILE_DIR,
    profile_exists: fs.existsSync(PROFILE_DIR),
    last_error: state.lastError,
    last_event: state.lastEvent,
  };
}

export async function closeBrowser() {
  const ctx = state.context;
  state.context = null;
  state.page = null;
  state.headless = null;
  if (ctx) {
    try { await ctx.close(); } catch (e) { log('close error', e.message); }
  }
}

async function launch(headless) {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  let context;
  try {
    context = await chromium.launchPersistentContext(PROFILE_DIR, {
      // 'chromium' = full Chromium in new-headless mode (less likely to be flagged than headless-shell)
      channel: BROWSER === 'chromium' ? 'chromium' : BROWSER,
      headless,
      viewport: { width: 1280, height: 900 },
      args: ['--disable-blink-features=AutomationControlled'],
    });
  } catch (e) {
    const msg = String(e.message || e);
    if (/ProcessSingleton|profile.*in use|lock/i.test(msg)) {
      throw new GmsgError('PROFILE_LOCKED',
        `Browser profile is already in use: ${PROFILE_DIR}`,
        'Another google-messages-mcp process (or a probe/smoke run) holds the profile. Close it, or set GMSG_PROFILE_DIR to a different directory (requires re-pairing).');
    }
    if (/Executable doesn't exist|playwright install/i.test(msg)) {
      throw new GmsgError('BROWSER_MISSING', msg.split('\n')[0],
        'Run in the google-messages-mcp folder: npx playwright install chromium');
    }
    throw new GmsgError('LAUNCH_FAILED', msg.split('\n')[0], 'Check stderr logs; try GMSG_HEADLESS=0 to watch the browser.');
  }
  context.setDefaultTimeout(15000);
  context.setDefaultNavigationTimeout(NAV_TIMEOUT);
  context.on('close', () => {
    if (state.context === context) { state.context = null; state.page = null; state.headless = null; }
  });

  const page = context.pages()[0] || (await context.newPage());
  // Close any extra tabs restored from the profile: we own this profile, one tab only.
  for (const p of context.pages()) if (p !== page) await p.close().catch(() => {});

  if (headless) {
    // Hide "HeadlessChrome" from the UA so the web app does not refuse the browser.
    try {
      const ua = await page.evaluate(() => navigator.userAgent);
      if (/Headless/i.test(ua)) {
        const cdp = await context.newCDPSession(page);
        await cdp.send('Network.setUserAgentOverride', { userAgent: ua.replace(/HeadlessChrome/g, 'Chrome') });
      }
    } catch (e) { log('UA override failed', e.message); }
  }

  state.context = context;
  state.page = page;
  state.headless = headless;
  state.launchedAt = new Date().toISOString();
  log(`browser launched headless=${headless} profile=${PROFILE_DIR}`);
  return page;
}

/** Get the page, (re)launching if needed. `headless` null = keep current mode / default. */
export async function getPage({ headless = null } = {}) {
  if (signinRunning()) {
    throw new GmsgError('PAIRING_IN_PROGRESS', 'A manual sign-in window is open on the browser profile.',
      'Finish signing in (and confirm on your phone) in that window, then close it; or call gmsg_pair again to keep waiting.');
  }
  const want = headless === null ? (state.context ? state.headless : DEFAULT_HEADLESS) : headless;
  if (state.context && state.headless !== want) await closeBrowser();
  if (!state.context || !state.page || state.page.isClosed()) {
    if (state.context) await closeBrowser();
    await launch(want);
  }
  return state.page;
}

// ---------------------------------------------------------------------------
// Selector helpers
// ---------------------------------------------------------------------------
/** First Playwright locator (pw or css list) that currently matches, or null. */
export async function findLocator(scope, entry) {
  const list = entry.pw || entry.css;
  for (const sel of list) {
    const loc = scope.locator(sel).first();
    try {
      if ((await loc.count()) > 0) return { loc, sel };
    } catch { /* invalid selector variant: skip */ }
  }
  return null;
}

/** Poll until one of the selectors matches (visible) or timeout. */
export async function waitForAny(scope, entry, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = await findLocator(scope, entry);
    if (hit && (await hit.loc.isVisible().catch(() => false))) return hit;
    await sleep(300);
  }
  return null;
}

export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// In-page helper source (string) so every page.evaluate shares the fallback logic.
const QA = `
  const qa = (root, list) => { for (const s of list) { try { const r = root.querySelectorAll(s); if (r.length) return Array.from(r); } catch {} } return []; };
  const q1 = (root, list) => qa(root, list)[0] || null;
  const txt = (el) => el ? (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim() : '';
`;

// ---------------------------------------------------------------------------
// App state detection
// ---------------------------------------------------------------------------
/** Returns 'paired' | 'unpaired' | 'in_use' | 'loading'. */
export async function detectState(page) {
  if (await findLocator(page, SELECTORS.useHereButton)) return 'in_use';
  const url = page.url();
  if (/\/web\/(authentication|welcome)|accounts\.google\.com/.test(url)) return 'unpaired';
  if (await findLocator(page, SELECTORS.welcomeSignIn)) return 'unpaired';
  if (await findLocator(page, SELECTORS.qrCode).then((h) => h && /authentication/.test(url))) return 'unpaired';
  const paired = await page.evaluate(`(() => { ${QA} return qa(document, ${JSON.stringify(SELECTORS.pairedMarker.css)}).length > 0; })()`).catch(() => false);
  if (paired && /\/web\/conversations/.test(url)) return 'paired';
  return 'loading';
}

async function waitForSettledState(page, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let s = 'loading';
  while (Date.now() < deadline) {
    s = await detectState(page);
    if (s !== 'loading') return s;
    await sleep(500);
  }
  return s;
}

/** Handle the "Messages for web is open in another tab/window" dialog. */
async function handleUseHere(page) {
  const hit = await findLocator(page, SELECTORS.useHereButton);
  if (!hit) return false;
  if (!AUTO_USE_HERE) {
    throw new GmsgError('SESSION_IN_USE', 'Messages for web reports it is open in another tab/window.',
      'Close the other Messages tab, or set GMSG_AUTO_USE_HERE=1 so the server clicks "Use here".');
  }
  // The server owns this profile and runs a single tab; any other tab in our context is stale.
  for (const p of state.context.pages()) if (p !== page) await p.close().catch(() => {});
  await hit.loc.click();
  state.lastEvent = { event: 'clicked_use_here', at: new Date().toISOString() };
  log('clicked "Use here"');
  await sleep(1500);
  return true;
}

/** Ensure browser is up, on Messages, and paired. Returns the page. */
export async function ensureReady() {
  const page = await getPage();
  // On the pairing page, don't navigate away (that would rotate the QR mid-scan); the app redirects itself once paired.
  if (!/messages\.google\.com\/web\/(conversations|authentication)/.test(page.url())) {
    await page.goto(`${BASE_URL}/web/conversations`, { waitUntil: 'domcontentloaded' });
  }
  let s = await waitForSettledState(page);
  if (s === 'in_use') { await handleUseHere(page); s = await waitForSettledState(page, 20000); }
  if (s === 'unpaired') {
    throw new GmsgError('NOT_PAIRED', 'Google Messages for Web is not paired with a phone in this browser profile.', 'Run gmsg_pair: it shows a QR code to scan, or opens a window to sign in with Google and approve on the phone.');
  }
  if (s !== 'paired') {
    throw new GmsgError('TIMEOUT', `Messages did not finish loading (state=${s}, url=${page.url()}).`,
      'Retry; if it persists run with GMSG_HEADLESS=0 to see the page, or run `npm run probe` to check selectors.');
  }
  return page;
}

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------
async function captureQr(page) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const hit = await waitForAny(page, SELECTORS.qrCode, 20000);
  if (hit) {
    await hit.loc.screenshot({ path: QR_PATH });
    return { qr_element_found: true, selector: hit.sel };
  }
  await page.screenshot({ path: QR_PATH });
  return { qr_element_found: false, selector: null };
}

// --- Manual Google sign-in window -------------------------------------------
// Live check 2026-12-01: messages.google.com/web/welcome offered ONLY Google-account
// sign-in (no QR) and /web/authentication redirected there. Google blocks sign-in in
// Playwright-controlled browsers, so we open the SAME profile in a plain browser process
// (no automation flags), let the user sign in by hand, then hand the profile back to Playwright.
const SIGNIN_INSTRUCTIONS = [
  'A normal browser window opened on Google Messages for Web (not automated).',
  'Click "Sign In" and sign in with the SAME Google account the phone\'s Messages app uses.',
  'Approve the pairing on the phone when asked (Messages app may show matching emoji / a prompt). If a QR code is offered instead, scan it: Messages app > profile picture > Device pairing > QR code scanner.',
  'If asked to remember/trust this computer, choose yes.',
  'When your conversations appear the server closes the window itself (or you can close it).',
];

// Chrome holds <profile>\lockfile exclusively while running. We can't track the spawned PID:
// when the parent is elevated Chrome relaunches itself de-elevated and the original process exits.
function profileLocked() {
  try { fs.closeSync(fs.openSync(path.join(PROFILE_DIR, 'lockfile'), 'r+')); return false; }
  catch (e) { return e.code === 'EBUSY' || e.code === 'EPERM'; }
}

export function signinRunning() {
  const s = state.signin;
  if (!s || s.exited || state.context) return false;
  if (s.error) { s.exited = true; return false; }
  if (Date.now() - s.startedAt < 15000 || profileLocked()) return true; // 15s grace for startup
  s.exited = true;
  return false;
}

function browserExecutable() {
  if (process.env.GMSG_BROWSER_PATH) return process.env.GMSG_BROWSER_PATH;
  if (BROWSER === 'chromium') return chromium.executablePath();
  const rel = BROWSER === 'chrome' ? 'Google\\Chrome\\Application\\chrome.exe' : 'Microsoft\\Edge\\Application\\msedge.exe';
  for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean)) {
    const p = path.join(base, rel);
    if (fs.existsSync(p)) return p;
  }
  throw new GmsgError('BROWSER_MISSING', `Could not find the ${BROWSER} executable.`, 'Set GMSG_BROWSER_PATH to the browser .exe.');
}

function startSignin() {
  const exe = browserExecutable();
  const args = [`--user-data-dir=${PROFILE_DIR}`, '--no-first-run', '--no-default-browser-check'];
  if (SIGNIN_WATCH) args.push('--remote-debugging-port=0'); // lets us notice completion; no automation flags
  args.push(`${BASE_URL}/web/conversations`);
  const proc = spawn(exe, args, { stdio: 'ignore' });
  const s = { proc, exe, startedAt: Date.now(), exited: false, error: null };
  proc.on('error', (e) => { s.error = e.message; });
  proc.unref();
  state.signin = s;
  state.lastEvent = { event: 'signin_window_opened', at: new Date().toISOString() };
  log(`manual sign-in window: ${exe}`);
}

async function signinDevtools() {
  const f = path.join(PROFILE_DIR, 'DevToolsActivePort');
  try {
    if (state.signin && fs.statSync(f).mtimeMs < state.signin.startedAt - 2000) return null; // stale file from an older run
    const port = Number(fs.readFileSync(f, 'utf8').split(/\r?\n/)[0]);
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return { port, pages: list.filter((t) => t.type === 'page') };
  } catch { return null; }
}

// Minimal raw CDP call over WebSocket (only used after sign-in is done, never on Google sign-in pages).
function cdp(wsUrl, method, params = {}) {
  return new Promise((resolve, reject) => {
    let done = false;
    const ws = new WebSocket(wsUrl);
    const finish = (fn, v) => { if (!done) { done = true; clearTimeout(t); try { ws.close(); } catch {} fn(v); } };
    const t = setTimeout(() => finish(reject, new Error('cdp timeout')), 8000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }));
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id === 1) m.error ? finish(reject, new Error(m.error.message)) : finish(resolve, m.result); };
    ws.onerror = () => finish(reject, new Error('cdp websocket error'));
    ws.onclose = () => finish(resolve, null);
  });
}

async function signinLooksPaired(info) {
  const pg = info.pages.find((p) => /messages\.google\.com\/web\/conversations/.test(p.url));
  if (!pg || !pg.webSocketDebuggerUrl) return false;
  const expr = `!!document.querySelector(${JSON.stringify(SELECTORS.pairedMarker.css.join(','))})`;
  const r = await cdp(pg.webSocketDebuggerUrl, 'Runtime.evaluate', { expression: expr, returnByValue: true }).catch(() => null);
  return !!(r && r.result && r.result.value === true);
}

async function closeSigninWindow(port) {
  try {
    const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    await cdp(v.webSocketDebuggerUrl, 'Browser.close').catch(() => {});
  } catch (e) { log('graceful close failed', e.message); }
  const until = Date.now() + 15000;
  while (profileLocked() && Date.now() < until) await sleep(300);
  await sleep(500);
  if (state.signin) state.signin.exited = !profileLocked();
  return !profileLocked();
}

/** Close a manual sign-in window on our profile (also one left over from an earlier server run). */
export async function cancelSignin() {
  if (state.context || !profileLocked()) { state.signin = null; return false; }
  const info = await signinDevtools();
  const closed = info ? await closeSigninWindow(info.port) : false;
  if (closed) state.signin = null;
  return closed;
}

async function waitForSignin(waitSeconds) {
  const s = state.signin;
  const base = { method: 'google_signin_window', browser_exe: s.exe, instructions: SIGNIN_INSTRUCTIONS };
  const deadline = Date.now() + waitSeconds * 1000;
  while (Date.now() < deadline && signinRunning()) {
    if (SIGNIN_WATCH) {
      const info = await signinDevtools();
      if (info && (await signinLooksPaired(info))) {
        await sleep(6000); // let the app persist its keys before closing
        await closeSigninWindow(info.port);
        break;
      }
    }
    await sleep(2000);
  }
  if (signinRunning()) return { ...base, paired: false, timed_out: true, window_still_open: true };
  state.signin = null;
  if (s.error) throw new GmsgError('LAUNCH_FAILED', `Sign-in window failed: ${s.error}`, 'Check GMSG_BROWSER / GMSG_BROWSER_PATH.');
  try {
    await ensureReady(); // reopens the profile under Playwright to confirm
    state.lastEvent = { event: 'paired', at: new Date().toISOString() };
    return { ...base, paired: true, window_still_open: false };
  } catch (e) {
    if (e.code === 'NOT_PAIRED') return { ...base, paired: false, window_still_open: false, note: 'Window closed but the profile is not paired. Run gmsg_pair again.' };
    throw e;
  }
}

/**
 * Pair this browser profile with the phone.
 *  method 'auto' (default): try the QR page in a headed Playwright window; if Google offers no QR,
 *         fall back to the manual sign-in window. 'qr' / 'signin' force one path.
 *  waitSeconds=0 returns right after the QR is captured / the sign-in window is opened.
 */
export async function pair({ waitSeconds = 120, method = 'auto' } = {}) {
  if (signinRunning()) return waitForSignin(waitSeconds); // resume waiting on an open window
  if (method === 'signin') {
    await closeBrowser();
    startSignin();
    return waitSeconds ? waitForSignin(waitSeconds) : { method: 'google_signin_window', paired: false, browser_exe: state.signin.exe, instructions: SIGNIN_INSTRUCTIONS, window_still_open: true };
  }
  return pairQr({ waitSeconds, method });
}

async function pairQr({ waitSeconds, method }) {
  const page = await getPage({ headless: false });
  await page.goto(`${BASE_URL}/web/authentication`, { waitUntil: 'domcontentloaded' });
  await sleep(2500);

  let s = await detectState(page);
  if (s === 'in_use') { await handleUseHere(page); s = await detectState(page); }
  if (s === 'paired' || /\/web\/conversations/.test(page.url())) {
    s = await waitForSettledState(page, 15000);
    if (s === 'paired') return { method: 'none', already_paired: true, paired: true, page_url: page.url() };
  }

  // Choose the QR flow, never Google-account sign-in (blocked under automation).
  const qrBtn = await findLocator(page, SELECTORS.pairWithQrButton);
  if (qrBtn && (await qrBtn.loc.isVisible().catch(() => false))) {
    await qrBtn.loc.click().catch(() => {});
    await sleep(1500);
  }

  // No QR on offer (current Google behaviour: welcome page with Google sign-in only)?
  const qrSeen = await waitForAny(page, SELECTORS.qrCode, 8000);
  if (!qrSeen && method === 'auto') {
    log(`no QR code offered (url=${page.url()}); falling back to manual sign-in window`);
    await closeBrowser();
    return pair({ waitSeconds, method: 'signin' });
  }

  // "Remember this computer" on, if present.
  let remember = 'not_found';
  const tog = await findLocator(page, SELECTORS.rememberToggle);
  if (tog) {
    const checked = (await tog.loc.getAttribute('aria-checked').catch(() => null))
      ?? String(await tog.loc.isChecked().catch(() => ''));
    if (checked === 'true') remember = 'already_on';
    else { await tog.loc.click().catch(() => {}); remember = 'turned_on'; }
  }

  const qr = await captureQr(page);
  const result = { method: 'qr', already_paired: false, paired: false, qr_path: QR_PATH, remember_toggle: remember, ...qr, page_url: page.url() };
  if (!waitSeconds) return result;

  // Wait for pairing; refresh qr.png periodically because the code rotates.
  const deadline = Date.now() + waitSeconds * 1000;
  let lastQr = Date.now();
  while (Date.now() < deadline) {
    if (/\/web\/conversations/.test(page.url())) {
      const st = await waitForSettledState(page, 30000);
      if (st === 'paired') {
        state.lastEvent = { event: 'paired', at: new Date().toISOString() };
        await sleep(4000); // let the app persist keys to IndexedDB
        if (DEFAULT_HEADLESS) await closeBrowser(); // next call relaunches headless
        return { ...result, paired: true, page_url: `${BASE_URL}/web/conversations` };
      }
    }
    if (Date.now() - lastQr > 15000) {
      const hit = await findLocator(page, SELECTORS.qrCode);
      if (hit) await hit.loc.screenshot({ path: QR_PATH }).catch(() => {});
      lastQr = Date.now();
    }
    await sleep(1000);
  }
  return { ...result, timed_out: true };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------
const EXTRACT_CONVERSATIONS = (S) => `(() => { ${QA}
  const S = ${JSON.stringify(S)};
  const items = qa(document, S.conversationItem.css);
  return items.map((it) => {
    const a = it.matches('a') ? it : q1(it, S.conversationLink.css);
    const href = a ? a.getAttribute('href') || '' : '';
    const m = href.match(/\\/conversations\\/([^/?#]+)/);
    const unread = S.conversationUnread.css.some((s) => { try { return it.matches(s) || !!it.querySelector(s) || (a && a.matches(s)); } catch { return false; } })
      || /\\bunread\\b/i.test((a && a.getAttribute('aria-label')) || '');
    return {
      conversation_id: m ? decodeURIComponent(m[1]) : null,
      name: txt(q1(it, S.conversationName.css)),
      snippet: txt(q1(it, S.conversationSnippet.css)),
      timestamp: txt(q1(it, S.conversationTimestamp.css)),
      unread,
      aria_label: (a && a.getAttribute('aria-label')) || null,
    };
  }).filter((c) => c.conversation_id && c.conversation_id !== 'new');
})()`;

async function scrapeConversations(page, want) {
  let list = [];
  let stale = 0;
  for (let i = 0; i < 40; i++) {
    list = await page.evaluate(EXTRACT_CONVERSATIONS(SELECTORS));
    if (list.length >= want) break;
    const before = list.length;
    const scrolled = await page.evaluate(`(() => { ${QA}
      const sc = q1(document, ${JSON.stringify(SELECTORS.conversationList.css)});
      if (!sc) return false;
      let el = sc; while (el && el.scrollHeight <= el.clientHeight + 2) el = el.parentElement;
      if (!el) return false; el.scrollTop = el.scrollHeight; return true; })()`);
    if (!scrolled) break;
    await sleep(800);
    const after = (await page.evaluate(EXTRACT_CONVERSATIONS(SELECTORS))).length;
    stale = after > before ? 0 : stale + 1;
    if (stale >= 2) break;
  }
  return list;
}

export async function listConversations({ limit = 20, unreadOnly = false } = {}) {
  const page = await ensureReady();
  if (!/\/web\/conversations\/?$/.test(page.url())) {
    // list is visible on thread pages too, so only navigate if it is missing
    if (!(await findLocator(page, SELECTORS.conversationItem))) {
      await page.goto(`${BASE_URL}/web/conversations`, { waitUntil: 'domcontentloaded' });
      await waitForSettledState(page);
    }
  }
  const hit = await waitForAny(page, SELECTORS.conversationItem, 15000);
  if (!hit) {
    throw new GmsgError('SELECTOR_MISSING', 'No conversation list items found (SELECTORS.conversationItem).',
      'Google may have changed the DOM. Run `npm run probe` and update SELECTORS in src/browser.mjs.');
  }
  const all = await scrapeConversations(page, unreadOnly ? Math.max(limit * 4, 100) : limit);
  const filtered = unreadOnly ? all.filter((c) => c.unread) : all;
  return filtered.slice(0, limit);
}

export async function searchConversations({ query, scan = 150 } = {}) {
  const page = await ensureReady();
  await waitForAny(page, SELECTORS.conversationItem, 15000);
  const all = await scrapeConversations(page, scan);
  const q = query.toLowerCase();
  const qDigits = query.replace(/\D/g, '');
  return all.filter((c) => {
    const hay = `${c.name} ${c.snippet} ${c.aria_label || ''}`.toLowerCase();
    if (hay.includes(q)) return true;
    return qDigits.length >= 4 && hay.replace(/\D/g, '').includes(qDigits);
  });
}

/** Resolve a name to exactly one conversation. */
export async function resolveByName(name) {
  const matches = await searchConversations({ query: name });
  const lower = name.trim().toLowerCase();
  const exact = matches.filter((c) => c.name.toLowerCase() === lower);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new GmsgError('AMBIGUOUS', `${exact.length} conversations are named "${name}".`, `Use conversation_id instead: ${exact.map((c) => c.conversation_id).join(', ')}`);
  }
  const nameHits = matches.filter((c) => c.name.toLowerCase().includes(lower));
  if (nameHits.length === 1) return nameHits[0];
  if (nameHits.length > 1) {
    throw new GmsgError('AMBIGUOUS', `"${name}" matches ${nameHits.length} conversations: ${nameHits.slice(0, 8).map((c) => `${c.name} (${c.conversation_id})`).join('; ')}`, 'Use a more specific name or conversation_id.');
  }
  throw new GmsgError('NOT_FOUND', `No conversation found for "${name}" in the loaded list.`, 'Check gmsg_list_conversations / gmsg_search, or use phone_number to start a new chat.');
}

export async function openConversation(id) {
  const page = await ensureReady();
  const target = new RegExp(`/web/conversations/${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[/?#]|$)`);
  if (!target.test(page.url())) {
    const link = page.locator(`a[href$="/conversations/${id}"]`).first();
    if ((await link.count()) > 0) await link.click();
    else await page.goto(`${BASE_URL}/web/conversations/${encodeURIComponent(id)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForURL(target, { timeout: 15000 }).catch(() => {});
  }
  if (!target.test(page.url())) {
    throw new GmsgError('NOT_FOUND', `Could not open conversation ${id} (url=${page.url()}).`, 'Verify the conversation_id with gmsg_list_conversations.');
  }
  // wait for thread or composer
  const ok = (await waitForAny(page, SELECTORS.messageWrapper, 12000)) || (await findLocator(page, SELECTORS.composeInput));
  if (!ok) {
    throw new GmsgError('SELECTOR_MISSING', 'Conversation opened but no messages or compose box were found.',
      'Run `npm run probe` on a paired session and update SELECTORS.messageWrapper / composeInput.');
  }
  return page;
}

export async function conversationTitle(page) {
  return page.evaluate(`(() => { ${QA}
    const h = q1(document, ${JSON.stringify(SELECTORS.conversationHeaderName.css)});
    if (h && txt(h)) return txt(h);
    const sel = document.querySelector('a[aria-selected="true"], a.selected, a[aria-current="page"]');
    if (sel) { const n = q1(sel, ${JSON.stringify(SELECTORS.conversationName.css)}); if (n) return txt(n); }
    return (document.title || '').replace(/\\s*[-|].*Messages.*$/i, '').trim() || null; })()`);
}

const EXTRACT_MESSAGES = (S) => `(() => { ${QA}
  const S = ${JSON.stringify(S)};
  const wrappers = qa(document, S.messageWrapper.css);
  const seps = qa(document, S.threadTimestamp.css);
  return wrappers.map((w) => {
    // nearest preceding separator timestamp
    let sep = null;
    for (const s of seps) { if (s.compareDocumentPosition(w) & Node.DOCUMENT_POSITION_FOLLOWING) sep = s; else break; }
    const ariaEl = q1(w, S.messageAriaHolder.css);
    const aria = (ariaEl && ariaEl.getAttribute('aria-label')) || w.getAttribute('aria-label') || '';
    const isOut = w.getAttribute('is-outgoing');
    let direction = isOut === 'true' ? 'outgoing' : isOut === 'false' ? 'incoming' : null;
    if (!direction) direction = /outgoing/i.test(w.className) || /^you said/i.test(aria) ? 'outgoing' : (/incoming/i.test(w.className) || aria ? 'incoming' : 'unknown');
    const parts = qa(w, S.messageText.css).map(txt).filter(Boolean);
    return {
      id: w.getAttribute('msg-id') || w.getAttribute('data-e2e-message-id') || null,
      direction,
      text: parts.length ? Array.from(new Set(parts)).join('\\n') : txt(w),
      timestamp: sep ? txt(sep) : null,
      aria_label: aria || null,
      status: txt(q1(w, S.messageStatus.css)) || null,
    };
  });
})()`;

export async function readConversation({ conversationId, limit = 30 }) {
  const page = await openConversation(conversationId);
  await sleep(800);
  let msgs = await page.evaluate(EXTRACT_MESSAGES(SELECTORS));
  let stale = 0;
  for (let i = 0; i < 30 && msgs.length < limit && stale < 2; i++) {
    const scrolled = await page.evaluate(`(() => { ${QA}
      const w = q1(document, ${JSON.stringify(SELECTORS.messageWrapper.css)});
      let el = w || q1(document, ${JSON.stringify(SELECTORS.messagesScroller.css)});
      while (el && el.scrollHeight <= el.clientHeight + 2) el = el.parentElement;
      if (!el) return false; el.scrollTop = 0; return true; })()`);
    if (!scrolled) break;
    await sleep(1200);
    const next = await page.evaluate(EXTRACT_MESSAGES(SELECTORS));
    stale = next.length > msgs.length ? 0 : stale + 1;
    msgs = next;
  }
  const title = await conversationTitle(page);
  return { conversation_id: conversationId, title, page_url: page.url(), count: Math.min(limit, msgs.length), messages: msgs.slice(-limit) };
}

// ---------------------------------------------------------------------------
// Sending (only ever called after a confirmed token in server.mjs)
// ---------------------------------------------------------------------------
async function outgoingCount(page) {
  return page.evaluate(EXTRACT_MESSAGES(SELECTORS)).then((m) => m.filter((x) => x.direction === 'outgoing').length);
}

async function typeAndSend(page, text) {
  const input = await waitForAny(page, SELECTORS.composeInput, 15000);
  if (!input) throw new GmsgError('SELECTOR_MISSING', 'Compose box not found (SELECTORS.composeInput).', 'Run `npm run probe` and update SELECTORS.composeInput.');
  const before = await outgoingCount(page);
  await input.loc.click();
  await input.loc.fill(text);
  const btn = await findLocator(page, SELECTORS.sendButton);
  if (btn && (await btn.loc.isEnabled().catch(() => false))) await btn.loc.click();
  else await input.loc.press('Enter');

  // Verify the outgoing bubble appeared.
  const probe = text.replace(/\s+/g, ' ').trim().slice(0, 40);
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await sleep(700);
    const msgs = await page.evaluate(EXTRACT_MESSAGES(SELECTORS));
    const out = msgs.filter((m) => m.direction === 'outgoing');
    const mine = [...out].reverse().find((m) => m.text.replace(/\s+/g, ' ').includes(probe));
    if (out.length > before && mine) {
      await sleep(1500); // give status a moment to move past "Sending"
      const again = (await page.evaluate(EXTRACT_MESSAGES(SELECTORS))).filter((m) => m.direction === 'outgoing');
      const final = [...again].reverse().find((m) => m.text.replace(/\s+/g, ' ').includes(probe)) || mine;
      return { verified: true, status: final.status, aria_label: final.aria_label, message_id: final.id };
    }
  }
  const leftover = await input.loc.inputValue().catch(() => null);
  return { verified: false, status: null, compose_box_still_has_text: !!leftover };
}

export async function sendToConversation({ conversationId, text }) {
  const page = await openConversation(conversationId);
  const title = await conversationTitle(page);
  const res = await typeAndSend(page, text);
  return { conversation_id: conversationId, recipient: title, ...res };
}

export async function sendToNewNumber({ phone, text }) {
  const page = await ensureReady();
  const start = await findLocator(page, SELECTORS.startChatButton);
  if (start) await start.loc.click();
  else await page.goto(`${BASE_URL}/web/conversations/new`, { waitUntil: 'domcontentloaded' });
  const input = await waitForAny(page, SELECTORS.contactInput, 15000);
  if (!input) throw new GmsgError('SELECTOR_MISSING', 'Start-chat contact input not found (SELECTORS.contactInput).', 'Run `npm run probe` on the Start chat page and update SELECTORS.contactInput.');
  await input.loc.fill(phone);
  const sendTo = await waitForAny(page, SELECTORS.sendToButton, 8000);
  if (sendTo) await sendTo.loc.click();
  else await input.loc.press('Enter');
  await page.waitForURL(/\/web\/conversations\/(?!new)[^/?#]+/, { timeout: 20000 }).catch(() => {});
  const m = page.url().match(/\/web\/conversations\/([^/?#]+)/);
  if (!m || m[1] === 'new') {
    throw new GmsgError('TIMEOUT', `Start chat did not open a conversation for ${phone}.`, 'Check the number; run with GMSG_HEADLESS=0 to watch the flow.');
  }
  const res = await typeAndSend(page, text);
  return { conversation_id: decodeURIComponent(m[1]), recipient: (await conversationTitle(page)) || phone, ...res };
}

// ---------------------------------------------------------------------------
// Archive / unarchive (only ever called after a confirmed token in server.mjs)
// ---------------------------------------------------------------------------
// The archived dialog exposes no ids, so ids archived through this server are remembered by name here.
const ARCHIVE_MAP_PATH = path.join(DATA_DIR, 'archived-map.json');

function readArchiveMap() {
  try { return JSON.parse(fs.readFileSync(ARCHIVE_MAP_PATH, 'utf8')); } catch { return {}; }
}
function writeArchiveMap(map) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(ARCHIVE_MAP_PATH, JSON.stringify(map, null, 2));
}
export function recordArchived(targets) {
  const map = readArchiveMap();
  for (const t of targets) map[t.conversation_id] = { name: t.name, archived_at: new Date().toISOString() };
  writeArchiveMap(map);
}
export function forgetArchived(ids) {
  const map = readArchiveMap();
  for (const id of ids) delete map[id];
  writeArchiveMap(map);
}
export function lookupArchived(ids) {
  const map = readArchiveMap();
  return ids.map((id) => ({ conversation_id: id, name: map[id] ? map[id].name : null }));
}

async function dismissOverlays(page) {
  for (let i = 0; i < 3; i++) {
    if ((await page.locator('.cdk-overlay-backdrop-showing').count().catch(() => 0)) === 0) return;
    const done = await findLocator(page, SELECTORS.archivedDialogDone);
    if (done) await done.loc.click().catch(() => {}); else await page.keyboard.press('Escape');
    await sleep(500);
  }
}

/** Make sure the inbox list is on screen with no dialog/menu open. */
async function ensureInbox(page) {
  await dismissOverlays(page);
  if (!/messages\.google\.com\/web\/conversations/.test(page.url()) || !(await findLocator(page, SELECTORS.conversationItem))) {
    await page.goto(`${BASE_URL}/web/conversations`, { waitUntil: 'domcontentloaded' });
    await waitForSettledState(page);
  }
  const hit = await waitForAny(page, SELECTORS.conversationItem, 15000);
  if (!hit) {
    throw new GmsgError('SELECTOR_MISSING', 'No conversation list items found (SELECTORS.conversationItem).',
      'Google may have changed the DOM. Run `npm run probe` and update SELECTORS in src/browser.mjs.');
  }
}

/** Scroll the inbox list to its end; returns true if the list container could be scrolled. */
async function scrollInboxToEnd(page) {
  return page.evaluate(`(() => { ${QA}
    const sc = q1(document, ${JSON.stringify(SELECTORS.conversationList.css)});
    if (!sc) return false;
    let el = sc; while (el && el.scrollHeight <= el.clientHeight + 2) el = el.parentElement;
    if (!el) return false; el.scrollTop = el.scrollHeight; return true; })()`);
}

/** Click "Load more conversations" if shown. Uses an in-page click: the button sits outside the viewport so a real click times out. */
async function clickLoadMore(page) {
  const more = await findLocator(page, SELECTORS.loadMoreConversations);
  if (!more || !(await more.loc.isVisible().catch(() => false))) return false;
  await more.loc.evaluate((el) => el.click()).catch(() => {});
  return true;
}

/** Scroll until the inbox stops growing; returns every {conversation_id,name} loaded. */
async function loadWholeInbox(page, { stopWhen = null } = {}) {
  let prev = -1;
  let stale = 0;
  let list = [];
  for (let i = 0; i < 1500 && stale < 5; i++) {
    list = await page.evaluate(EXTRACT_CONVERSATIONS(SELECTORS));
    if (stopWhen && stopWhen(list)) break;
    if (i % 20 === 0) log(`inbox load round ${i}: ${list.length} conversations`);
    stale = list.length > prev ? 0 : stale + 1;
    prev = list.length;
    // Scrolling alone does not page the list: a "Load more conversations" button sits at its end.
    if (!(await clickLoadMore(page))) await scrollInboxToEnd(page);
    await sleep(1200);
  }
  return list.map((c) => ({ conversation_id: c.conversation_id, name: c.name }));
}

/** Resolve archive targets WITHOUT changing anything: all inbox conversations, or the given ids. */
export async function collectArchiveTargets({ ids = null, all = false }) {
  const page = await ensureReady();
  await ensureInbox(page);
  const inbox = await loadWholeInbox(page, all ? {} : { stopWhen: (l) => ids.every((id) => l.some((c) => c.conversation_id === id)) });
  if (all) return inbox;
  const byId = new Map(inbox.map((c) => [c.conversation_id, c]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length) {
    throw new GmsgError('NOT_FOUND', `${missing.length} conversation_id(s) are not in the inbox (already archived, or wrong id): ${missing.slice(0, 10).join(', ')}`,
      'Check ids with gmsg_list_conversations; archived conversations cannot be archived again.');
  }
  return ids.map((id) => byId.get(id));
}

async function locateInboxLink(page, id) {
  const link = page.locator(`a[data-e2e-conversation][href$="/conversations/${id.replace(/"/g, '')}"]`).first();
  let prev = -1;
  for (let i = 0; i < 120; i++) {
    if ((await link.count()) > 0) return link;
    const n = await page.locator('a[data-e2e-conversation]').count();
    if (n === prev && i > 3) break;
    prev = n;
    if (!(await clickLoadMore(page)) && !(await scrollInboxToEnd(page))) break;
    await sleep(1500);
  }
  return null;
}

async function archiveOne(page, id) {
  await dismissOverlays(page);
  const link = await locateInboxLink(page, id);
  if (!link) throw new GmsgError('NOT_FOUND', 'conversation is no longer in the inbox list', 'Already archived or deleted.');
  await link.scrollIntoViewIfNeeded();
  await link.hover();
  const btn = link.locator(SELECTORS.conversationMenuButton.css.join(',')).first();
  if ((await btn.count()) === 0) throw new GmsgError('SELECTOR_MISSING', 'item menu button not found (SELECTORS.conversationMenuButton)', 'Run `npm run probe`.');
  await btn.click();
  const mi = await waitForAny(page, SELECTORS.archiveMenuItem, 5000);
  if (!mi) {
    await page.keyboard.press('Escape');
    throw new GmsgError('SELECTOR_MISSING', 'Archive menu entry not found (SELECTORS.archiveMenuItem)', 'Run `npm run probe` and update SELECTORS.archiveMenuItem.');
  }
  await mi.loc.click();
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if ((await link.count()) === 0) return;
    await sleep(400);
  }
  throw new GmsgError('UNVERIFIED', 'Archive was clicked but the conversation is still in the inbox list', 'Check the inbox before retrying.');
}

/** Archive each target one by one, re-locating each time. Per-item failures never abort the batch. */
export async function archiveConversations(targets) {
  const page = await ensureReady();
  await ensureInbox(page);
  const archived = [];
  const failed = [];
  for (const t of targets) {
    try {
      await archiveOne(page, t.conversation_id);
      archived.push(t.conversation_id);
      recordArchived([t]);
      await sleep(600);
    } catch (e) {
      failed.push({ id: t.conversation_id, reason: `${e.code || 'ERROR'}: ${String(e.message).split('\n')[0]}` });
      await dismissOverlays(page).catch(() => {});
    }
  }
  return { archived, failed };
}

const ARCHIVED_NAMES = (S) => `(() => { ${QA}
  return qa(document, ${JSON.stringify(S.archivedItem.css)}).map((it) => txt(q1(it, ${JSON.stringify(S.archivedItemName.css)})));
})()`;

async function openArchivedDialog(page) {
  await dismissOverlays(page);
  const menu = await waitForAny(page, SELECTORS.mainMenuButton, 8000);
  if (!menu) throw new GmsgError('SELECTOR_MISSING', 'Main menu button not found (SELECTORS.mainMenuButton).', 'Run `npm run probe`.');
  await menu.loc.click();
  const nav = await waitForAny(page, SELECTORS.navArchived, 8000);
  if (!nav) throw new GmsgError('SELECTOR_MISSING', 'Archived nav entry not found (SELECTORS.navArchived).', 'Run `npm run probe`.');
  await nav.loc.click();
  // empty archive shows no rows, so just wait for the dialog element then let rows load
  const start = Date.now();
  while (Date.now() - start < 10000 && !(await findLocator(page, SELECTORS.archivedDialog))) await sleep(300);
  if (!(await findLocator(page, SELECTORS.archivedDialog))) throw new GmsgError('SELECTOR_MISSING', 'Archived dialog did not open (SELECTORS.archivedDialog).', 'Run `npm run probe`.');
  await sleep(2500);
}

/** Scroll the archived dialog until its row count stops growing; returns the names in DOM order. */
async function loadWholeArchived(page) {
  let prev = -1;
  let stale = 0;
  let names = [];
  for (let i = 0; i < 200 && stale < 3; i++) {
    names = await page.evaluate(ARCHIVED_NAMES(SELECTORS));
    stale = names.length > prev ? 0 : stale + 1;
    prev = names.length;
    await page.evaluate(`(() => { ${QA}
      let el = q1(document, ${JSON.stringify(SELECTORS.archivedDialog.css)});
      while (el && el.scrollHeight <= el.clientHeight + 2) el = el.parentElement;
      if (el) el.scrollTop = el.scrollHeight; })()`);
    await sleep(1000);
  }
  return names;
}

/** Preview helper: how many archived rows carry each requested name (read-only; opens then closes the dialog). */
export async function countArchivedByName(names) {
  const page = await ensureReady();
  await ensureInbox(page);
  await openArchivedDialog(page);
  try {
    const all = await loadWholeArchived(page);
    return names.map((n) => all.filter((x) => x === n).length);
  } finally {
    await dismissOverlays(page).catch(() => {});
  }
}

/** Unarchive by name (rows have no ids). targets: [{conversation_id, name}]. */
export async function unarchiveConversations(targets) {
  const page = await ensureReady();
  await ensureInbox(page);
  const unarchived = [];
  const failed = [];
  try {
    await openArchivedDialog(page);
    await loadWholeArchived(page);
    const wantByName = new Map();
    for (const t of targets) wantByName.set(t.name, (wantByName.get(t.name) || 0) + 1);
    for (const t of targets) {
      try {
        if (!(await findLocator(page, SELECTORS.archivedDialog))) await openArchivedDialog(page); // dialog may close itself when emptied
        const rows = page.locator(SELECTORS.archivedItem.css[0]);
        const total = await rows.count();
        const idxs = [];
        for (let i = 0; i < total; i++) {
          const n = (await rows.nth(i).locator(SELECTORS.archivedItemName.css[0]).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
          if (n === t.name) idxs.push(i);
        }
        if (idxs.length === 0) throw new GmsgError('NOT_FOUND', 'no archived conversation with the remembered name', 'It may already be unarchived.');
        if (idxs.length > wantByName.get(t.name)) throw new GmsgError('AMBIGUOUS', `${idxs.length} archived conversations share this name, only ${wantByName.get(t.name)} requested`, 'Unarchive it manually in the app.');
        const row = rows.nth(idxs[0]);
        await row.scrollIntoViewIfNeeded();
        await row.locator(SELECTORS.unarchiveButton.css.join(',')).first().click();
        const deadline = Date.now() + 12000;
        let gone = false;
        while (Date.now() < deadline) {
          const left = (await findLocator(page, SELECTORS.archivedDialog)) ? await rows.count() : 0;
          if (left < total) { gone = true; break; }
          await sleep(400);
        }
        if (!gone) throw new GmsgError('UNVERIFIED', 'Unarchive was clicked but the archived row is still listed', 'Check the archived list before retrying.');
        unarchived.push(t.conversation_id);
        forgetArchived([t.conversation_id]);
        await sleep(600);
      } catch (e) {
        failed.push({ id: t.conversation_id, reason: `${e.code || 'ERROR'}: ${String(e.message).split('\n')[0]}` });
      }
    }
  } finally {
    await dismissOverlays(page).catch(() => {});
  }
  return { unarchived, failed };
}

// ---------------------------------------------------------------------------
// Probe: report which SELECTORS entries match the current page (for DOM fixes).
// ---------------------------------------------------------------------------
export async function probeSelectors(page) {
  const out = {};
  for (const [name, entry] of Object.entries(SELECTORS)) {
    const list = entry.pw || entry.css;
    out[name] = [];
    for (const sel of list) {
      let n = 0;
      try { n = await page.locator(sel).count(); } catch { n = -1; }
      out[name].push({ sel, count: n });
    }
  }
  return out;
}
