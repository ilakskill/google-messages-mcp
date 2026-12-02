# Google Messages Manager

Client-side inbox management for [Google Messages for Web](https://messages.google.com/web): folders, rules, pinning, dimming, highlighting and quick filtering. Google Messages has no folders or rules, so this adds them as a visual layer in your browser. It is shipped as an Edge/Chromium MV3 extension and as an equivalent single-file userscript, both built from the same `extension/core.js`.

## Safety

It never sends a message, never clicks Send, and never archives, deletes, blocks or changes anything in your Google Messages account. It only reads the conversation list and toggles CSS classes on rows (it never removes nodes Google owns). The folder-assign menu is its own element, not one of Google's menus. `scripts/test-rules.mjs` includes a source check that forbids `fetch`, `XMLHttpRequest`, `innerHTML`, `.click(`, `dispatchEvent` and `eval` in the shipped code.

## Install: Microsoft Edge (extension)

1. Open `edge://extensions`.
2. Turn on **Developer mode** (bottom-left or top-right toggle).
3. Click **Load unpacked** and select the `extension` folder of this repo (`C:\Dev\google-messages-mcp\extension`).
4. Open https://messages.google.com/web and reload the tab. A folder bar appears above the conversation list.
5. Settings page: `edge://extensions` > Google Messages Manager > Details > Extension options (or the gear button in the folder bar).

No icons are bundled; Edge shows a default placeholder.

## Install: userscript (Tampermonkey / Violentmonkey)

1. Install Tampermonkey or Violentmonkey in the browser.
2. Run `node scripts/build-userscript.mjs` to (re)generate `userscript/google-messages-manager.user.js`.
3. Open that file in the userscript manager (drag it into the browser, or create a new script and paste the contents) and save.
4. Reload https://messages.google.com/web.

Do not install both the extension and the userscript at once; they would each add a bar. They also use separate storage, so use Export / Import to move settings between them.

## Features

- **Folders**: user-defined name and color. Assign a conversation with the small `▾` control on its row, or Shift+right-click the row. The bar above the list shows All, each folder with a count, and Unfiled; clicking one hides non-matching rows.
- **Rules**: ordered list. Conditions: name contains / equals / regex, snippet contains / regex, name looks like a phone number or short code, unread; each can be negated; combined with ALL or ANY. Actions: move to folder, highlight with a color, pin to top (visual only, via CSS `order`), dim. First matching rule wins unless marked "continue", in which case later rules can add actions not already set. A folder you assign by hand beats rule-derived folders.
- **Quick filter**: box in the bar matches words against name and snippet, within the selected folder.
- **Import / Export**: whole settings as JSON with a `version` field (currently 1) for future migration. Importing loads into the editor; press Save to keep it.
- Rules re-run on list render and on DOM mutations (debounced MutationObserver), so they survive re-rendering and virtual scrolling.
- Follows Google's dark theme (detected from the page background).

## Data and privacy

Everything stays in local browser storage: `chrome.storage.local` for the extension, `GM_getValue`/`GM_setValue` for the userscript. There are no network requests, no remote code and no analytics. The extension requests only the `storage` permission and runs only on `https://messages.google.com/web/*`. Assignments are keyed by conversation id (from the `/web/conversations/<id>` link), with the contact name stored as a fallback label.

## Known limits

- **Not tested against the live site.** Selectors are reused from `src/browser.mjs` (verified there against the live paired site), but the injected UI, row ordering and hiding have only been checked by reading code and unit-testing the logic.
- Counts and rules only see conversations Google has loaded into the page. Scroll to load older ones; they are classified as they appear.
- Pinning uses CSS `order`, so while something is pinned the row container is switched to a column flexbox. If Google's layout does not tolerate that, the pin has no visible effect.
- The `▾` control sits inside the row element; if Google changes how rows are wrapped it may overlap row content.
- Rules look at the displayed name and snippet text only; renamed contacts re-evaluate on the next render.
- Settings do not sync between browsers or devices.
- If Google changes its DOM, a single `[GMM]` warning is logged to the console and the extension does nothing until the selectors in `core.js` (mirrored from `src/browser.mjs`) are updated.

## Development

- `node scripts/test-rules.mjs` runs the rule engine and data model tests.
- `node scripts/build-userscript.mjs` regenerates the userscript from `extension/core.js` and `extension/styles.css`; do not edit the generated file.
