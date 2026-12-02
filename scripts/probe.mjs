// Selector probe: opens Messages with the server's profile and prints which SELECTORS entries match.
// Stop the MCP server first (the profile can only be open once).
//   node scripts/probe.mjs                     probe the conversation list page
//   node scripts/probe.mjs <conversation_id>   also open that thread and probe it
//   node scripts/probe.mjs --new               also open Start chat and probe it
//   node scripts/probe.mjs /web/authentication also open that path and probe it
// Set GMSG_HEADLESS=0 to watch. Writes ~/.google-messages-mcp/probe.png and probe-dom.html.
import fs from 'node:fs';
import path from 'node:path';
import * as gm from '../src/browser.mjs';

const arg = process.argv[2];
const dump = async (page, label) => {
  console.log(`\n=== ${label}  state=${await gm.detectState(page)}  url=${page.url()} ===`);
  const res = await gm.probeSelectors(page);
  for (const [name, hits] of Object.entries(res)) {
    const best = hits.find((h) => h.count > 0);
    console.log(`${best ? 'OK  ' : '--  '}${name.padEnd(24)} ${best ? `${best.sel}  (x${best.count})` : 'no match'}`);
  }
};

try {
  const page = await gm.getPage();
  await page.goto(`${gm.BASE_URL}/web/conversations`, { waitUntil: 'domcontentloaded' });
  await gm.sleep(8000);
  await dump(page, 'landing');
  if (arg && arg.startsWith('/')) {
    await page.goto(`${gm.BASE_URL}${arg}`, { waitUntil: 'domcontentloaded' });
    await gm.sleep(8000);
    await dump(page, `path ${arg}`);
  } else if (arg === '--new') {
    await page.goto(`${gm.BASE_URL}/web/conversations/new`, { waitUntil: 'domcontentloaded' });
    await gm.sleep(5000);
    await dump(page, 'start chat');
  } else if (arg) {
    await page.goto(`${gm.BASE_URL}/web/conversations/${arg}`, { waitUntil: 'domcontentloaded' });
    await gm.sleep(6000);
    await dump(page, `conversation ${arg}`);
  }
  fs.mkdirSync(gm.DATA_DIR, { recursive: true });
  await page.screenshot({ path: path.join(gm.DATA_DIR, 'probe.png') });
  fs.writeFileSync(path.join(gm.DATA_DIR, 'probe-dom.html'), await page.content());
  console.log(`\nSaved ${path.join(gm.DATA_DIR, 'probe.png')} and probe-dom.html (contains message content: keep private)`);
} catch (e) {
  console.error('probe failed:', e.code || '', e.message);
  process.exitCode = 1;
} finally {
  await gm.closeBrowser();
}
