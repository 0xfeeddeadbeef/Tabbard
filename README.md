# Tabbard

The dead simple browser extension for Chrome and Firefox that copies the titles and URLs of your open tabs to the clipboard.

## Installation

Install from

- [Google Chrome Web Store](https://chrome.google.com/webstore/detail/tabbard/jjgomhmmlcknccaafhilfiodnfbommae)
- [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/tabbard/)

**or** enable developer mode and load the unpacked extension (Chrome), or load `manifest.json` from `about:debugging` (Firefox).

Requires Chrome 121 or later (or another Chromium-based browser of the same version), or Firefox 121 or later.

## Usage

Click the Tabbard toolbar button, or choose **Copy all tab URLs** from the page's context menu. In Firefox, and in Chrome 150 or later, the menu item is also on the context menu of tabs.

What gets copied:

- **Selected tabs:** if you selected several tabs in the window (Ctrl+click or Shift+click on tabs; ⌘+click on macOS), only those tabs are copied. The button tooltip and the menu item then read **Copy selected tab URLs**.
- **Otherwise:** the tabs of all open windows, or only of the current window if that option is enabled.

Each tab is copied as its title followed by its URL on the next line, with an empty line between tabs. Lines end with CRLF on Windows and LF elsewhere. A tab that has no address yet, for example because it is still opening, is left out.

If copying fails, the toolbar button shows a red **!** badge. That includes a copy for which no tab had an address: the clipboard then keeps what it had. Click the button again to retry; the badge disappears after the next successful copy. If Tabbard can't save the error and has no earlier report to show, the tooltip says so instead of pointing to the options page.

The options page shows the last saved error and offers a **Report this problem on GitHub** link. Opening that link sends the technical details shown on the options page to GitHub to fill in a new issue, and the issue is published only if you submit it. Tabbard doesn't add your tabs' titles or addresses to those details, but they include the browser's error messages word for word.

## Options

- **Copy URLs only:** copy one URL per line, without titles.
- **Current window only:** copy the tabs of the window where you clicked, instead of all windows.

## How Tabbard keeps working when browsers change

Chrome runs `background.js` as a service worker and Firefox runs it as an event page, and both keep changing what these contexts may do. Tabbard never checks which browser it runs in. Before it uses an API, it checks that the API exists:

- **Clipboard methods:** Tabbard tries them in this order and uses the first one that works:
  1. the Clipboard API
  2. `document.execCommand('copy')`
  3. an offscreen document, which is Chrome's way
  4. as a last resort, `clipboard.html` opened in an inactive tab that closes by itself

  After that, it starts with the method that worked last, for as long as the browser keeps the background script running. Browsers stop that script when it has nothing to do, and the order starts over with the next click.
- **Background environment:** the manifest asks browsers that support both kinds of background context to keep the event page (`preferred_environment`).
- **Missing APIs:** if an optional browser API is missing, only its feature stops working, not the whole extension.

The [Browser canary](.github/workflows/browser-canary.yml) workflow checks this every Monday. It loads Tabbard into Chrome stable, beta and canary, and Firefox ESR, stable, beta and nightly. In each browser it checks that the clipboard methods listed at the top of [test/e2e.mjs](test/e2e.mjs) are all there, copies tabs with every one of them, and compares the system clipboard with the exact text it expects. If a check fails, a clipboard method is missing, or a browser change pushes Tabbard onto a fallback, the workflow opens a GitHub issue labeled `browser-canary`. It closes that issue when everything passes again. Problems in beta, canary and nightly builds show up weeks before those versions reach users.

## Development

```sh
npm install
npm run lint             # ESLint
npm run lint:extension   # web-ext lint (Firefox / AMO rules)
npm test                 # Unit tests, which need no browser
npm run package          # Builds the extension package into dist/
npm run test:package     # Builds the package and checks what is in it
npm run test:e2e -- --browser chrome                     # Canary on this computer
npm run test:e2e -- --browser firefox --channel nightly
```

The unit tests in [test/unit](test/unit) run `background.js`, `clipboard.js` and `options.js` in Node against a simulated browser, in which each test decides when a browser call answers or fails. They cover the timing and the errors that a real browser produces only by chance, such as two quick clicks, a clipboard method that hangs or a full disk.

The end-to-end test downloads the browser into `~/.cache/tabbard-browsers`, opens a visible window and overwrites the clipboard, so leave the computer alone while it runs. On Linux it needs an X server, such as `xvfb-run`, and `xclip`. Run `node test/e2e.mjs` without arguments to see its options. It exits with 1 if a check failed, including when the options page never enables its controls or the background script doesn't answer. Exit code 3 means the test setup failed, for example because the browser couldn't start or load Tabbard.

For Firefox Beta, the canary uses the released Beta version from [Mozilla's product details](https://product-details.mozilla.org/1.0/firefox_versions.json) rather than the Developer Edition version. The two builds can ship at different times.

### Expected warnings

Chrome and Firefox share one `manifest.json`, so each browser warns about the parts meant for the other one. Each browser ignores the part it warns about and loads the rest, so these warnings need no fix:

- **Chrome** (`chrome://extensions`): `'background.scripts' requires manifest version of 2 or lower.` Firefox needs `background.scripts` to run `background.js` as an event page. Chrome ignores it because `background.service_worker` is also set, and runs the service worker.
- **Firefox** (`about:debugging` and the Browser Console): `Warning processing permissions: Error processing permissions.2: Value "offscreen" must either: …` Chrome needs the `offscreen` permission for its offscreen document. Firefox doesn't have the offscreen API, and [Mozilla doesn't plan to add it](https://bugzilla.mozilla.org/show_bug.cgi?id=1807830). Tabbard checks that the API exists before using it, so Firefox skips that clipboard method.
- **`npm run lint:extension`:** reports the same `offscreen` permission and API calls, and `runtime.getContexts`, which Tabbard only calls for Chrome's offscreen document. It also reports that `background.preferred_environment` needs Firefox 136 or later, and `data_collection_permissions` Firefox 140 or later (142 on Android); older versions ignore both keys. These are warnings, not errors, and don't block publishing on Firefox Add-ons.

A separate manifest for each browser would remove these warnings, but would need a build step for each browser. You also couldn't load the folder straight into the browser any more.

## License

Tabbard is under the [MIT license](LICENSE). Its offscreen document code is derived from a Chrome Extensions sample by Google under the Apache License 2.0; [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt) has the details and that license, and is part of the extension package.
