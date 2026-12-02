// Smoke test: talks to the server over stdio with the MCP SDK client.
//   node scripts/smoke.mjs              tools/list + gmsg_status (no browser launch)
//   node scripts/smoke.mjs --check      also gmsg_status check=true (launches headless, detects pairing)
//   node scripts/smoke.mjs --qr         also gmsg_pair method=qr wait_seconds=0 (VISIBLE window, saves qr.png, closes on exit)
//   node scripts/smoke.mjs --validate   also gmsg_send_message with no recipient (expects BAD_INPUT; sends nothing)
//   node scripts/smoke.mjs --list      also gmsg_list_conversations limit=5 (needs pairing)
// Never sends a message.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.resolve(here, '..', 'src', 'server.mjs');
const flags = new Set(process.argv.slice(2));

const transport = new StdioClientTransport({ command: process.execPath, args: [entry], stderr: 'inherit' });
const client = new Client({ name: 'gmsg-smoke', version: '0.0.1' });
await client.connect(transport);

const show = (label, res) => {
  console.log(`\n=== ${label} ===`);
  for (const c of res.content || []) {
    if (c.type === 'text') console.log(c.text);
    else console.log(`[${c.type} content block, ${c.mimeType || ''}, ${c.data ? c.data.length : 0} base64 chars]`);
  }
};

const tools = await client.listTools();
console.log('=== tools/list ===');
for (const t of tools.tools) console.log(`- ${t.name}: ${Object.keys(t.inputSchema?.properties || {}).join(', ') || '(no args)'}`);

show('gmsg_status', await client.callTool({ name: 'gmsg_status', arguments: {} }));
if (flags.has('--check')) show('gmsg_status check=true', await client.callTool({ name: 'gmsg_status', arguments: { check: true } }, undefined, { timeout: 120000 }));
if (flags.has('--qr')) show('gmsg_pair method=qr wait_seconds=0', await client.callTool({ name: 'gmsg_pair', arguments: { wait_seconds: 0, method: 'qr' } }, undefined, { timeout: 120000 }));
// Input validation only: no recipient -> BAD_INPUT before any browser work. Never sends.
if (flags.has('--validate')) show('gmsg_send_message (no recipient, expect BAD_INPUT)', await client.callTool({ name: 'gmsg_send_message', arguments: { text: 'smoke-test, not sent' } }));
if (flags.has('--list')) show('gmsg_list_conversations', await client.callTool({ name: 'gmsg_list_conversations', arguments: { limit: 5 } }, undefined, { timeout: 120000 }));

await client.close();
