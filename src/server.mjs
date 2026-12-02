#!/usr/bin/env node
// google-messages MCP server (stdio). Drives Google Messages for Web through Playwright.
// Every tool returns {ok:true,data} or {ok:false,code,message,remedy} as JSON text and never throws.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import crypto from 'node:crypto';
import fs from 'node:fs';
import * as gm from './browser.mjs';

const TOKEN_TTL_MS = 5 * 60 * 1000;
const tokens = new Map(); // token -> { hash, expires, preview }

function result(payload, extra = []) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }, ...extra] };
}

function fail(err) {
  const code = err instanceof gm.GmsgError ? err.code : /Timeout/i.test(err?.name || err?.message || '') ? 'TIMEOUT' : 'INTERNAL';
  const remedy = err instanceof gm.GmsgError ? err.remedy
    : code === 'TIMEOUT' ? 'Retry; if it repeats, run with GMSG_HEADLESS=0 to watch, or `npm run probe` to check selectors.'
    : 'See server stderr; retry or call gmsg_status.';
  const e = { code, message: String(err?.message || err).split('\n')[0] };
  gm.setLastError(e);
  gm.log('error', code, e.message);
  return result({ ok: false, code, message: e.message, remedy });
}

/** Wrap a handler: serialize through the browser queue, never throw. */
function tool(fn, { queued = true } = {}) {
  return async (args) => {
    try {
      const out = queued ? await gm.run(() => fn(args || {})) : await fn(args || {});
      if (out && out.__raw) return out.__raw;
      return result({ ok: true, data: out });
    } catch (err) {
      return fail(err);
    }
  };
}

function normalizePhone(p) {
  const s = String(p).trim();
  const digits = s.replace(/\D/g, '');
  if (digits.length < 3) throw new gm.GmsgError('BAD_INPUT', `"${p}" is not a phone number.`, 'Pass digits, e.g. +16155551234.');
  if (s.startsWith('+')) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`; // US default
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return digits; // short codes etc.
}

function hashOf(recipientKey, text) {
  return crypto.createHash('sha256').update(JSON.stringify([recipientKey, text])).digest('hex');
}

function pruneTokens() {
  const now = Date.now();
  for (const [k, v] of tokens) if (v.expires < now) tokens.delete(k);
}

/** Resolve the recipient to a stable key without sending anything. */
async function resolveRecipient({ conversation_id, name, phone_number }) {
  const given = [conversation_id, name, phone_number].filter((v) => v !== undefined && v !== null && String(v).trim() !== '');
  if (given.length !== 1) {
    throw new gm.GmsgError('BAD_INPUT', 'Provide exactly one of conversation_id, name, phone_number.', 'Pick one recipient field.');
  }
  if (phone_number) {
    const phone = normalizePhone(phone_number);
    // Prefer an existing thread whose list entry shows this number.
    const hits = await gm.searchConversations({ query: phone.replace(/^\+1/, '') });
    const exact = hits.filter((c) => c.name.replace(/\D/g, '').endsWith(phone.replace(/\D/g, '').slice(-10)));
    if (exact.length === 1) return { key: `id:${exact[0].conversation_id}`, kind: 'existing_conversation', conversation_id: exact[0].conversation_id, display: exact[0].name, phone };
    return { key: `phone:${phone}`, kind: 'new_chat', conversation_id: null, display: phone, phone };
  }
  if (name) {
    const c = await gm.resolveByName(name);
    return { key: `id:${c.conversation_id}`, kind: 'existing_conversation', conversation_id: c.conversation_id, display: c.name };
  }
  const page = await gm.openConversation(String(conversation_id));
  const title = await gm.conversationTitle(page);
  return { key: `id:${conversation_id}`, kind: 'existing_conversation', conversation_id: String(conversation_id), display: title };
}

// ---------------------------------------------------------------------------
const server = new McpServer({ name: 'google-messages', version: '0.1.0' });

server.registerTool('gmsg_status', {
  title: 'Google Messages status',
  description: 'Browser up?, paired?, page URL, last error. check=true launches the browser (headless) if needed to determine pairing; default only reports current state without launching.',
  inputSchema: { check: z.boolean().optional().describe('Launch/inspect the browser to determine pairing (slower). Default false.') },
  annotations: { readOnlyHint: true },
}, tool(async ({ check = false }) => {
  // Not queued: a plain status call must answer even while gmsg_pair is waiting for a scan.
  const base = gm.snapshot();
  let paired = 'unknown';
  let check_error;
  if (check) {
    try {
      await gm.run(() => gm.ensureReady());
      paired = true;
    } catch (e) {
      if (e.code === 'NOT_PAIRED') paired = false;
      else check_error = { code: e.code || 'ERROR', message: e.message, remedy: e.remedy };
    }
  } else if (base.browser_up && base.page_url) {
    paired = /\/web\/authentication/.test(base.page_url) ? false : /\/web\/conversations/.test(base.page_url) ? 'likely' : 'unknown';
  }
  return { ...gm.snapshot(), paired, pending_send_tokens: tokens.size, ...(check_error ? { check_error } : {}) };
}, { queued: false }));

server.registerTool('gmsg_pair', {
  title: 'Pair Google Messages (QR)',
  description: 'Pair this server\'s browser profile with the phone (needs the user). method "auto" (default): opens a VISIBLE browser on the pairing page; if Google offers a QR code it turns on "Remember this computer", saves the QR to ~/.google-messages-mcp/qr.png and returns it as an image (scan: Messages app > profile picture > Device pairing > QR code scanner). If no QR is offered (current Google behaviour: Google-account sign-in only), it opens a plain non-automated browser window on the same profile for the user to sign in by hand and approve on the phone; the server detects completion and closes it. Waits up to wait_seconds (default 120); wait_seconds=0 returns right away (then call gmsg_pair again to keep waiting, or gmsg_status check=true). Relay the returned instructions to the user.',
  inputSchema: {
    wait_seconds: z.number().int().min(0).max(900).optional().describe('Seconds to wait for pairing. Default 120; 0 = return right away.'),
    method: z.enum(['auto', 'qr', 'signin', 'cancel']).optional().describe('auto (default) | qr (QR page only) | signin (manual Google sign-in window) | cancel (close an open sign-in window).'),
  },
}, tool(async ({ wait_seconds = 120, method = 'auto' }) => {
  if (method === 'cancel') return { signin_window_closed: await gm.cancelSignin(), ...gm.snapshot() };
  const r = await gm.pair({ waitSeconds: wait_seconds, method });
  const extra = [];
  if (r.method === 'qr' && !r.paired && fs.existsSync(gm.QR_PATH)) {
    extra.push({ type: 'image', data: fs.readFileSync(gm.QR_PATH).toString('base64'), mimeType: 'image/png' });
  }
  if (r.timed_out) {
    const payload = { ok: false, code: 'TIMEOUT', message: `Not paired within ${wait_seconds}s.`,
      remedy: r.method === 'qr'
        ? 'The pairing window stays open: scan the QR in it (or qr.png), then call gmsg_pair again (it re-checks) or gmsg_status with check=true.'
        : 'The sign-in window stays open: finish signing in and approve on the phone, then call gmsg_pair again to resume waiting.',
      data: r };
    gm.setLastError({ code: 'TIMEOUT', message: payload.message });
    return { __raw: result(payload, extra) };
  }
  return { __raw: result({ ok: true, data: r }, extra) };
}));

server.registerTool('gmsg_list_conversations', {
  title: 'List conversations',
  description: 'List recent conversations: name, snippet, timestamp text, unread flag, conversation_id.',
  inputSchema: {
    limit: z.number().int().min(1).max(500).optional().describe('Default 20.'),
    unread_only: z.boolean().optional().describe('Default false.'),
  },
  annotations: { readOnlyHint: true },
}, tool(async ({ limit = 20, unread_only = false }) => {
  const conversations = await gm.listConversations({ limit, unreadOnly: unread_only });
  return { count: conversations.length, conversations };
}));

server.registerTool('gmsg_read_conversation', {
  title: 'Read a conversation',
  description: 'Read messages from one conversation (by conversation_id or name). Returns direction (incoming/outgoing), text, timestamp, aria label, status. Scrolls up to load older messages up to limit.',
  inputSchema: {
    conversation_id: z.string().optional(),
    name: z.string().optional().describe('Contact/conversation name; must match exactly one conversation.'),
    limit: z.number().int().min(1).max(500).optional().describe('Default 30 (most recent).'),
  },
  annotations: { readOnlyHint: true },
}, tool(async ({ conversation_id, name, limit = 30 }) => {
  if (!conversation_id && !name) throw new gm.GmsgError('BAD_INPUT', 'Provide conversation_id or name.', 'Get ids from gmsg_list_conversations.');
  const id = conversation_id || (await gm.resolveByName(name)).conversation_id;
  return gm.readConversation({ conversationId: id, limit });
}));

server.registerTool('gmsg_search', {
  title: 'Search conversations',
  description: 'Find conversations whose name, snippet or number contains the query (scans the loaded conversation list, scrolling to load up to `scan` entries).',
  inputSchema: {
    query: z.string().min(1),
    scan: z.number().int().min(10).max(1000).optional().describe('How many list entries to scan. Default 150.'),
  },
  annotations: { readOnlyHint: true },
}, tool(async ({ query, scan = 150 }) => {
  const matches = await gm.searchConversations({ query, scan });
  return { query, count: matches.length, matches };
}));

server.registerTool('gmsg_send_message', {
  title: 'Send SMS/RCS (two-step)',
  description: 'Two-step send. Call 1 (no confirm_token): resolves the recipient and returns a preview plus a confirm_token valid 5 minutes, bound to the exact recipient and text; NOTHING is sent. Show the preview to the user. Call 2 with the same recipient fields, identical text and confirm_token: actually sends, then verifies the outgoing bubble and reports status. Recipient: exactly one of conversation_id, name, phone_number (new numbers go through Start chat).',
  inputSchema: {
    conversation_id: z.string().optional(),
    name: z.string().optional(),
    phone_number: z.string().optional(),
    text: z.string().min(1).max(5000),
    confirm_token: z.string().optional(),
  },
  annotations: { destructiveHint: true, openWorldHint: true },
}, tool(async ({ conversation_id, name, phone_number, text, confirm_token }) => {
  pruneTokens();
  const r = await resolveRecipient({ conversation_id, name, phone_number });
  const hash = hashOf(r.key, text);

  if (!confirm_token) {
    const token = crypto.randomBytes(4).toString('hex');
    const preview = { recipient: r.display, recipient_kind: r.kind, conversation_id: r.conversation_id, phone_number: r.phone || null, text, characters: text.length };
    tokens.set(token, { hash, expires: Date.now() + TOKEN_TTL_MS, preview });
    return { sent: false, preview, confirm_token: token, expires_in_seconds: TOKEN_TTL_MS / 1000,
      next_step: 'Confirm with the user, then call gmsg_send_message again with the same recipient field, identical text, and this confirm_token.' };
  }

  const t = tokens.get(confirm_token);
  if (!t) throw new gm.GmsgError('TOKEN_INVALID', 'confirm_token is unknown, already used, or expired.', 'Call gmsg_send_message without a token to get a fresh preview.');
  if (t.hash !== hash) throw new gm.GmsgError('TOKEN_MISMATCH', 'Recipient or text differs from the previewed message.', 'Resend with exactly the previewed recipient and text, or request a new preview.');
  tokens.delete(confirm_token); // single use, consumed before sending

  const res = r.conversation_id
    ? await gm.sendToConversation({ conversationId: r.conversation_id, text })
    : await gm.sendToNewNumber({ phone: r.phone, text });
  if (!res.verified) {
    throw new gm.GmsgError('SEND_UNVERIFIED', `Send was attempted but the outgoing bubble was not seen (compose box still has text: ${res.compose_box_still_has_text}).`,
      'Check the conversation with gmsg_read_conversation before retrying, to avoid a duplicate.');
  }
  return { sent: true, ...res };
}));

// --- archive / unarchive (two-step, batch) ---------------------------------
function idsHash(kind, ids) {
  return crypto.createHash('sha256').update(JSON.stringify([kind, [...ids].sort()])).digest('hex');
}

function cleanIds(ids) {
  const out = [...new Set((ids || []).map((s) => String(s).trim()).filter(Boolean))];
  if (!out.length) throw new gm.GmsgError('BAD_INPUT', 'conversation_ids is empty.', 'Pass at least one conversation_id from gmsg_list_conversations.');
  return out;
}

function takeToken(token, kind) {
  const t = tokens.get(token);
  if (!t || t.kind !== kind) throw new gm.GmsgError('TOKEN_INVALID', 'confirm_token is unknown, already used, or expired.', `Call without a token to get a fresh preview.`);
  return t;
}

server.registerTool('gmsg_archive_conversations', {
  title: 'Archive conversations (two-step)',
  description: 'Two-step archive. Call 1 (no confirm_token): resolves targets (conversation_ids, or all_in_inbox=true which scrolls the whole inbox) and returns {count, targets:[{conversation_id,name}]} plus a confirm_token valid 5 minutes, single use, bound to the sorted id list; NOTHING is archived. Call 2 with the same selector (same conversation_ids, or all_in_inbox=true) and the token: archives each conversation one by one via its item menu and returns {archived:[ids], failed:[{id,reason}]}; a per-item failure never aborts the batch. Archived conversations are recoverable with gmsg_unarchive_conversations.',
  inputSchema: {
    conversation_ids: z.array(z.string().min(1)).min(1).max(2000).optional().describe('Specific conversations. Exactly one of conversation_ids / all_in_inbox.'),
    all_in_inbox: z.boolean().optional().describe('Every conversation currently in the inbox.'),
    confirm_token: z.string().optional(),
  },
  annotations: { destructiveHint: true },
}, tool(async ({ conversation_ids, all_in_inbox, confirm_token }) => {
  pruneTokens();
  if ((conversation_ids && all_in_inbox) || (!conversation_ids && !all_in_inbox)) {
    throw new gm.GmsgError('BAD_INPUT', 'Provide exactly one of conversation_ids or all_in_inbox=true.', 'Pick one selector.');
  }
  const ids = conversation_ids ? cleanIds(conversation_ids) : null;

  if (!confirm_token) {
    const targets = await gm.collectArchiveTargets({ ids, all: !!all_in_inbox });
    if (!targets.length) throw new gm.GmsgError('NOT_FOUND', 'No conversations to archive.', 'The inbox is empty.');
    const mode = ids ? 'ids' : 'all';
    const hash = idsHash('archive', ids || targets.map((t) => t.conversation_id));
    const token = crypto.randomBytes(4).toString('hex');
    tokens.set(token, { kind: 'archive', mode, hash, expires: Date.now() + TOKEN_TTL_MS, targets });
    return { archived: false, count: targets.length, targets, confirm_token: token, expires_in_seconds: TOKEN_TTL_MS / 1000,
      next_step: 'Confirm with the user, then call gmsg_archive_conversations again with the same selector and this confirm_token.' };
  }

  const t = takeToken(confirm_token, 'archive');
  if (t.mode !== (ids ? 'ids' : 'all') || (ids && idsHash('archive', ids) !== t.hash)) {
    throw new gm.GmsgError('TOKEN_MISMATCH', 'Selector differs from the previewed one.', 'Re-send exactly the previewed selector, or request a new preview.');
  }
  tokens.delete(confirm_token); // single use, consumed before archiving
  return gm.archiveConversations(t.targets);
}));

server.registerTool('gmsg_unarchive_conversations', {
  title: 'Unarchive conversations (two-step)',
  description: 'Two-step unarchive, operating from the Archived view (drawer > Archived dialog, which lists names only, no ids). Only ids archived through gmsg_archive_conversations are known (remembered by name in ~/.google-messages-mcp/archived-map.json); unknown ids fail with NOT_FOUND. Call 1 (no confirm_token): verifies each name is present in the archived list and returns {count, targets} plus a 5-minute single-use confirm_token bound to the sorted id list; nothing changes. Call 2 with the same conversation_ids and token: unarchives each, returns {unarchived:[ids], failed:[{id,reason}]}.',
  inputSchema: {
    conversation_ids: z.array(z.string().min(1)).min(1).max(2000),
    confirm_token: z.string().optional(),
  },
  annotations: { destructiveHint: true },
}, tool(async ({ conversation_ids, confirm_token }) => {
  pruneTokens();
  const ids = cleanIds(conversation_ids);

  if (!confirm_token) {
    const known = gm.lookupArchived(ids);
    const unknown = known.filter((k) => !k.name).map((k) => k.conversation_id);
    if (unknown.length) {
      throw new gm.GmsgError('NOT_FOUND', `${unknown.length} conversation_id(s) were not archived through this server, so their archived name is unknown: ${unknown.slice(0, 10).join(', ')}`,
        'The archived list shows names only. Unarchive these manually in the app (drawer > Archived), or pass ids archived via gmsg_archive_conversations.');
    }
    const counts = await gm.countArchivedByName(known.map((k) => k.name));
    const targets = known.map((k, i) => ({ conversation_id: k.conversation_id, name: k.name, found_in_archive: counts[i] > 0 }));
    const missing = targets.filter((x) => !x.found_in_archive).map((x) => x.conversation_id);
    if (missing.length === targets.length) {
      throw new gm.GmsgError('NOT_FOUND', 'None of the requested conversations are in the archived list.', 'They may already be unarchived.');
    }
    const token = crypto.randomBytes(4).toString('hex');
    tokens.set(token, { kind: 'unarchive', hash: idsHash('unarchive', ids), expires: Date.now() + TOKEN_TTL_MS, targets: targets.filter((x) => x.found_in_archive) });
    return { unarchived: false, count: targets.length, targets, not_in_archive: missing, confirm_token: token, expires_in_seconds: TOKEN_TTL_MS / 1000,
      next_step: 'Confirm with the user, then call gmsg_unarchive_conversations again with the same conversation_ids and this confirm_token.' };
  }

  const t = takeToken(confirm_token, 'unarchive');
  if (idsHash('unarchive', ids) !== t.hash) {
    throw new gm.GmsgError('TOKEN_MISMATCH', 'conversation_ids differ from the previewed list.', 'Re-send exactly the previewed ids, or request a new preview.');
  }
  tokens.delete(confirm_token);
  const res = await gm.unarchiveConversations(t.targets.map(({ conversation_id, name }) => ({ conversation_id, name })));
  const skipped = ids.filter((id) => !t.targets.some((x) => x.conversation_id === id));
  return { ...res, failed: [...res.failed, ...skipped.map((id) => ({ id, reason: 'NOT_FOUND: not in the archived list at preview time' }))] };
}));

// ---------------------------------------------------------------------------
async function shutdown() {
  await gm.closeBrowser().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.stdin.on('close', shutdown);
process.on('unhandledRejection', (e) => gm.log('unhandledRejection', e?.message || e));

await server.connect(new StdioServerTransport());
gm.log(`google-messages MCP ready (profile=${gm.PROFILE_DIR})`);
