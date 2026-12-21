// End-to-end "canary" test for Tabbard.
//
// Loads the extension into a real browser, copies tabs and checks the system clipboard. The
// GitHub workflow in .github/workflows/browser-canary.yml runs it every week against stable
// and pre-release browsers, so a browser change that breaks Tabbard, or that pushes it onto a
// fallback, shows up before it reaches users.
//
// Usage:
//   node test/e2e.mjs --browser chrome|firefox [--channel <channel>] [--executable <path>]
//
// Channels: chrome: stable, beta, dev, canary. firefox: stable, beta, nightly, devedition, esr.
// Without --executable, the browser is downloaded into ~/.cache/tabbard-browsers, or into
// $TABBARD_BROWSER_CACHE.
//
// The test opens a visible browser window and overwrites the clipboard. On Linux it needs an
// X server (for example `xvfb-run`) and `xclip`.
//
// Exit codes: 0 if every check passed, 1 if a check failed, 2 for wrong arguments, and 3 if
// the test could not start the browser or load Tabbard into it. That last case is a problem
// of the test setup, such as a failed download or a driver that is too old for the browser,
// and says nothing about Tabbard.

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { Browser, detectBrowserPlatform, install, resolveBuildId } from '@puppeteer/browsers';
import puppeteer from 'puppeteer-core';

const execFileAsync = promisify(execFile);

const EXTENSION_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const MANIFEST = JSON.parse(await readFile(path.join(EXTENSION_DIR, 'manifest.json'), 'utf8'));
const GECKO_ID = MANIFEST.browser_specific_settings.gecko.id;
// Fixed moz-extension:// host, so that the test can open the options page in Firefox.
const FIREFOX_EXTENSION_UUID = '5ab6b1e4-7b0f-4c8e-9d63-2b5a3c0e7a11';
const SENTINEL = 'tabbard-e2e-clipboard-sentinel';
const EOL = process.platform === 'win32' ? '\r\n' : '\n';
const TIMEOUT_MS = 20_000;
// A copy may take this long with nothing wrong in the test: background.js gives the browser
// 10 s to list the tabs, and then 10 s to each clipboard method, or 25 s if it opens a page.
const COPY_TIMEOUT_MS = 75_000;
// For one run of the operating system's clipboard tool.
const CLIPBOARD_TOOL_TIMEOUT_MS = 10_000;
const TITLE_COPY_ALL = 'Copy all tab URLs';
const TITLE_COPY_SELECTED = 'Copy selected tab URLs';
const EXIT_CHECK_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_SETUP_FAILED = 3;

// How Tabbard should work when nothing changed in the browser: the background environment,
// and the clipboard methods that the browser must offer, in Tabbard's order of preference.
// An ordinary copy must use the first one. A method that is missing, new or in another place
// means that the browser changed what extensions get, which the canary reports even though
// Tabbard still copies through another method.
const EXPECTED = {
    chrome: {
        environment: 'service worker',
        strategies: ['clipboard-api', 'offscreen-document', 'helper-tab'],
        // Chrome 157 exposes the Clipboard API to extension service workers. Before that it
        // may be missing, and then Tabbard copies through the offscreen document.
        since: { 'clipboard-api': 157 }
    },
    firefox: {
        environment: 'document',
        strategies: ['clipboard-api', 'exec-command', 'helper-tab'],
        since: {}
    }
};
// What clipboard.html must copy with, when a clipboard method copies through that page.
// The page falls back to the Clipboard API, which needs a focus that it doesn't have.
const PAGE_STRATEGIES = ['offscreen-document', 'helper-tab'];
const EXPECTED_PAGE_METHOD = 'exec-command';

const { values: args } = parseArgs({
    options: {
        browser: { type: 'string' },
        channel: { type: 'string', default: 'stable' },
        executable: { type: 'string' }
    }
});

if (!Object.hasOwn(EXPECTED, args.browser ?? '')) {
    console.error('Usage: node test/e2e.mjs --browser chrome|firefox [--channel <channel>] [--executable <path>]');
    process.exit(EXIT_USAGE);
}

const expected = EXPECTED[args.browser];
const results = [];
// What the test is doing to get ready. Empty while checking Tabbard itself.
let setupStep = 'reading the versions of the browser drivers';
let instance;
let server;
let browserVersion = `${args.browser} ${args.channel}`;
let browserBuild = args.executable ? `executable ${args.executable}` : 'not installed';
let drivers = 'unknown';

try {
    // Scheduled runs use the latest drivers instead of the locked ones, so the versions that
    // really ran are part of every report.
    drivers = `puppeteer-core ${await packageVersion('puppeteer-core')}, @puppeteer/browsers ${await packageVersion('@puppeteer/browsers')}`;
    console.log(`Drivers: ${drivers}`);
    setupStep = 'installing the browser';
    const executablePath = args.executable ?? await installBrowser(args.browser, args.channel);
    setupStep = 'starting the browser';
    server = await startServer();
    instance = await withDeadline(launchBrowser(args.browser, executablePath), 2 * COPY_TIMEOUT_MS, 'the browser to start');
    browserVersion = await withDeadline(instance.version(), TIMEOUT_MS, 'the browser to tell its version');
    console.log(`Testing Tabbard in ${browserVersion}`);
    await runTests();
} catch (error) {
    const name = setupStep ? `Setup: ${setupStep}` : 'Test run';
    results.push({ name, ok: false, setup: Boolean(setupStep), details: describe(error) });
    console.log(`FAIL  ${name}\n      ${describe(error).replaceAll('\n', '\n      ')}`);
} finally {
    await instance?.close().catch(() => {});
    server?.close();
}

process.exitCode = await report();

async function runTests() {
    setupStep = 'loading Tabbard into the browser';
    const extension = await withDeadline(instance.installExtension(EXTENSION_DIR), TIMEOUT_MS, 'the browser to load Tabbard');
    let extensionBase;
    if (args.browser === 'chrome') {
        extensionBase = `chrome-extension://${extension.id}/`;
    } else {
        assert.equal(extension.id, GECKO_ID, 'Firefox installed the extension under an unexpected ID.');
        extensionBase = `moz-extension://${FIREFOX_EXTENSION_UUID}/`;
    }

    setupStep = 'opening the options page of Tabbard';
    const optionsUrl = `${extensionBase}options.html`;
    const optionsPage = await withDeadline(instance.newPage(), TIMEOUT_MS, 'a new tab');
    // Firefox sends no WebDriver BiDi load events for extension pages (bug 1755014), so the
    // navigation must not wait for them; waitForSelector() waits for the page instead.
    await withDeadline(optionsPage.goto(optionsUrl, args.browser === 'firefox' ? { waitUntil: [] } : {}), TIMEOUT_MS, 'the options page');
    setupStep = ''; // Enabling the checkbox is the job of options.js.
    await optionsPage.waitForSelector('#dontcopytitles:not([disabled])', { timeout: TIMEOUT_MS });
    // Nothing that the page is asked to do may take forever, or the run would hang instead of failing.
    const inOptionsPageWithin = (ms, fn, ...fnArgs) => withDeadline(optionsPage.evaluate(fn, ...fnArgs), ms, 'the options page to answer');
    const inOptionsPage = (fn, ...fnArgs) => inOptionsPageWithin(TIMEOUT_MS, fn, ...fnArgs);

    setupStep = 'opening the test pages';
    // Pages 1-3 open next to the options page; page 4 opens in a second window.
    const pages = [1, 2, 3, 4].map((n) => ({
        url: `http://127.0.0.1:${server.address().port}/page/${n}`,
        title: pageTitle(n)
    }));
    const readWindows = () => inOptionsPage(async () => {
        const current = await browser.tabs.getCurrent();
        const tabs = await browser.tabs.query({});
        const inTabStripOrder = (windowId) => tabs.filter((tab) => tab.windowId === windowId)
            .sort((a, b) => a.index - b.index)
            .map((tab) => ({ id: tab.id, url: tab.url, title: tab.title }));
        const otherWindowIds = [...new Set(tabs.map((tab) => tab.windowId))].filter((windowId) => windowId !== current.windowId);
        return { main: inTabStripOrder(current.windowId), others: otherWindowIds.map(inTabStripOrder) };
    });
    // The browser starts with a tab of its own, which Tabbard copies like any other tab.
    const initialTabs = (await readWindows()).main.filter((tab) => tab.url !== optionsUrl);

    await inOptionsPage(async (urls) => {
        const current = await browser.tabs.getCurrent();
        for (const url of urls.slice(0, 3)) {
            await browser.tabs.create({ url, windowId: current.windowId, active: false });
        }
        await browser.windows.create({ url: urls[3] });
        await browser.windows.update(current.windowId, { focused: true });
        await browser.tabs.update(current.id, { active: true });
    }, pages.map((page) => page.url));
    await poll('the test pages to load', () => inOptionsPage(async (titles) => {
        const tabs = await browser.tabs.query({});
        return titles.every((title) => tabs.some((tab) => tab.status === 'complete' && tab.title === title));
    }, pages.map((page) => page.title)));

    // Every tab that exists now, so that the checks can tell exactly what a copy must contain:
    // no tab missing, none twice, none that doesn't belong there.
    const windows = await readWindows();
    const optionsTab = { url: optionsUrl, title: 'Tabbard Options' };
    const mainWindow = [...windows.main.slice(0, initialTabs.length), optionsTab, ...pages.slice(0, 3)];
    const secondWindow = [pages[3]];
    const urlsOf = (tabs) => tabs.map((tab) => tab.url);
    try {
        assert.deepEqual(
            { main: urlsOf(windows.main), others: windows.others.map(urlsOf) },
            { main: [...urlsOf(initialTabs), optionsUrl, ...urlsOf(pages.slice(0, 3))], others: [urlsOf(secondWindow)] }
        );
    } catch (error) {
        throw new Error(`The browser does not have the tabs that the test opened, in the order in which it opened them.\n${describe(error)}`, { cause: error });
    }

    const block = (tab) => `${tab.title}${EOL}${tab.url}`;
    // Tabbard leaves out a tab that has no address.
    const textOf = (tabs, titles = true) => tabs.filter((tab) => tab.url)
        .map((tab) => (titles ? block(tab) : tab.url))
        .join(titles ? EOL + EOL : EOL);
    // The tabs of a window stay together and in the order of its tab strip. Which window
    // comes first is up to the browser.
    const allWindowsTexts = (titles = true) => [[mainWindow, secondWindow], [secondWindow, mainWindow]]
        .map((order) => textOf(order.flat(), titles));

    // Highlights the given URLs in the options page's window, or only the options page.
    const highlight = (urls = []) => inOptionsPage(async (urlsToHighlight) => {
        const current = await browser.tabs.getCurrent();
        const tabs = await browser.tabs.query({ windowId: current.windowId });
        const indices = urlsToHighlight.length > 0
            ? tabs.filter((tab) => urlsToHighlight.includes(tab.url)).map((tab) => tab.index)
            : [current.index];
        await browser.tabs.highlight({ windowId: current.windowId, tabs: indices });
    }, urls);

    // Copies as if the user clicked in the options page's window.
    const copy = async (message = {}) => {
        await writeClipboard(SENTINEL);
        const response = await inOptionsPageWithin(
            COPY_TIMEOUT_MS,
            (extra) => browser.runtime.sendMessage({ target: 'background', type: 'copy-tabs', ...extra }),
            message
        );
        assert.equal(response?.ok, true, `Tabbard reported a failed copy: ${response?.error ?? 'no response'}`);
        return { response, text: await waitForClipboardChange() };
    };

    // Answering the diagnostics request is the first check of background.js.
    setupStep = '';
    const diagnostics = await inOptionsPage(() => browser.runtime.sendMessage({ target: 'background', type: 'get-diagnostics' }));
    const offered = diagnostics?.strategies ?? [];
    console.log(`Background: ${diagnostics?.environment}; clipboard methods: ${offered.join(', ')}`);
    const majorVersion = Number(/\/(\d+)/.exec(browserVersion)?.[1]);
    // Methods that this browser version may still lack count only if the browser has them.
    const expectedStrategies = expected.strategies
        .filter((name) => !(majorVersion < expected.since[name]) || offered.includes(name));
    const [primary] = expectedStrategies;

    await check('Background runs in the expected environment', async () => {
        assert.equal(diagnostics?.environment, expected.environment,
            `background.js runs as a ${diagnostics?.environment}, not as a ${expected.environment}. `
            + 'The browser changed how it runs extension background scripts.');
    });

    await check('Offers the expected clipboard methods', async () => {
        assert.deepEqual(offered, expectedStrategies,
            `The browser offers the clipboard methods ${quote(offered)}, not ${quote(expectedStrategies)}. `
            + 'The browser changed which clipboard APIs extensions get. Tabbard copies with the first '
            + 'method that works, so a missing one may go unnoticed until the others fail too.');
    });

    let firstCopy;
    await check('Copies all tabs of all windows', async () => {
        firstCopy = await copy();
        assertOneOf(firstCopy.text, allWindowsTexts());
    });

    await check('Uses the primary clipboard method', async () => {
        assert.ok(firstCopy, 'There is no copy to inspect.');
        assert.equal(firstCopy.response.strategy, primary,
            `Copied through "${firstCopy.response.strategy}", not through "${primary}". `
            + 'Users still get their copy, but the primary method is missing or stopped working in this browser.');
        assertPageMethod(firstCopy.response);
    });

    const selection = [pages[0], pages[2]];
    const selectionText = textOf(selection);

    await check('Copies only the selected tabs', async () => {
        await highlight(selection.map((page) => page.url));
        const { text } = await copy();
        assert.equal(text, selectionText);
    });

    await check('Toolbar button title follows the selection', async () => {
        // Reset the previous selection. Firefox rejects bringToFront() on privileged
        // extension pages, so select the options tab through the tabs API instead.
        if (args.browser === 'firefox') {
            await highlight();
        } else {
            await withDeadline(optionsPage.bringToFront(), TIMEOUT_MS, 'the options page to come to the front');
        }
        // The titles describe the window that has the focus, which the second window took
        // when it opened. A display without a window manager may need a moment to give it back.
        await poll('the window of the options page to get the focus', () => inOptionsPage(async () => {
            const current = await browser.tabs.getCurrent();
            await browser.windows.update(current.windowId, { focused: true });
            return (await browser.windows.getLastFocused()).id === current.windowId;
        }));
        await highlight(selection.map((page) => page.url));
        await poll(`the title "${TITLE_COPY_SELECTED}"`, async () => (await getActionTitle()) === TITLE_COPY_SELECTED);
        await highlight();
        await poll(`the title "${TITLE_COPY_ALL}"`, async () => (await getActionTitle()) === TITLE_COPY_ALL);
    });

    // Every fallback must work too, so that it's ready on the day the primary method breaks.
    // A method that the browser no longer offers fails its check instead of dropping out of it.
    for (const strategy of new Set([...expectedStrategies, ...offered])) {
        await check(`Clipboard method "${strategy}" works`, async () => {
            assert.ok(offered.includes(strategy), `The browser does not offer "${strategy}" to Tabbard any more.`);
            await highlight(selection.map((page) => page.url));
            const { response, text } = await copy({ strategy });
            assert.equal(response.strategy, strategy);
            assert.equal(text, selectionText);
            assertPageMethod(response);
        });
    }

    if (offered.includes('helper-tab')) {
        await check('Copies made at the same time keep their order and leave out the helper tab', async () => {
            await highlight(selection.map((page) => page.url));
            await writeClipboard(SENTINEL);
            const responses = await inOptionsPageWithin(2 * COPY_TIMEOUT_MS, async () => {
                const { windowId, index } = await browser.tabs.getCurrent();
                const send = (extra) => browser.runtime.sendMessage({ target: 'background', type: 'copy-tabs', ...extra });
                // The helper opens only after the first copy has captured the selection.
                // Clear it then, so only the second copy can put all tabs on the clipboard.
                const second = new Promise((resolve) => {
                    browser.tabs.onCreated.addListener(function onCreated() {
                        browser.tabs.onCreated.removeListener(onCreated);
                        resolve(browser.tabs.highlight({ windowId, tabs: [index] }).then(() => send({})));
                    });
                });
                return Promise.all([send({ strategy: 'helper-tab' }), second]);
            });
            for (const response of responses) {
                assert.equal(response?.ok, true, `Tabbard reported a failed copy: ${response?.error ?? 'no response'}`);
            }
            // Both copies are done, so the clipboard must end up with the text of the second one.
            const candidates = allWindowsTexts();
            let text;
            await poll('the clipboard to have the second copy', async () => {
                text = await readClipboard();
                return candidates.includes(text);
            }).catch(() => {});
            assertOneOf(text, candidates);
        });
    }
    await highlight();

    await check('"Copy URLs only" option', async () => {
        await setOption('#dontcopytitles', 'dontCopyTitles', true);
        try {
            const { text } = await copy();
            assertOneOf(text, allWindowsTexts(false));
        } finally {
            await setOption('#dontcopytitles', 'dontCopyTitles', false);
        }
    });

    await check('"Current window only" option', async () => {
        await setOption('#copyonlycurrentwindow', 'copyOnlyCurrentWindow', true);
        try {
            const { text } = await copy();
            assert.equal(text, textOf(mainWindow));
        } finally {
            await setOption('#copyonlycurrentwindow', 'copyOnlyCurrentWindow', false);
        }
    });

    if (args.browser === 'chrome') {
        await check('Toolbar button click copies the tabs', async () => {
            await writeClipboard(SENTINEL);
            await withDeadline(extension.triggerAction(optionsPage), TIMEOUT_MS, 'the click on the toolbar button');
            // A click gets no answer, so the clipboard has to wait as long as Tabbard may try.
            assertOneOf(await waitForClipboardChange(COPY_TIMEOUT_MS), allWindowsTexts());
        });
    } else {
        results.push({ name: 'Toolbar button click copies the tabs', ok: null, details: 'Skipped: WebDriver BiDi cannot click extension buttons.' });
    }

    await check('No copy failure is recorded', async () => {
        const state = await inOptionsPage(async () => ({
            lastError: (await browser.storage.local.get('lastError')).lastError ?? null,
            badge: await browser.action.getBadgeText({})
        }));
        assert.equal(state.lastError, null, `Tabbard recorded a failure: ${JSON.stringify(state.lastError)}`);
        assert.equal(state.badge, '');
    });

    function getActionTitle() {
        return inOptionsPage(() => browser.action.getTitle({}));
    }

    async function setOption(selector, key, value) {
        await inOptionsPage((checkboxSelector, checked) => {
            const checkbox = document.querySelector(checkboxSelector);
            if (checkbox.checked !== checked) {
                checkbox.click();
            }
        }, selector, value);
        await poll(`option ${key} to be ${value}`, async () => {
            const stored = await inOptionsPage(
                async (storageKey) => (await browser.storage.local.get(storageKey))[storageKey] ?? false,
                key
            );
            return stored === value;
        });
    }
}

/**
 * Checks which method clipboard.html used, if the copy went through that page.
 * @param {{strategy: string, method?: string}} response - Tabbard's answer to a copy.
 */
function assertPageMethod(response) {
    if (PAGE_STRATEGIES.includes(response.strategy)) {
        assert.equal(response.method, EXPECTED_PAGE_METHOD,
            `clipboard.html copied with "${response.method}", not with "${EXPECTED_PAGE_METHOD}". `
            + `Users still get their copy, but "${EXPECTED_PAGE_METHOD}" stopped working in that page in this browser.`);
    }
}

/**
 * @param {string} text
 * @param {string[]} candidates - Every text that is right.
 */
function assertOneOf(text, candidates) {
    if (!candidates.includes(text)) {
        // Shows the difference to the first candidate, which is as good as any other.
        assert.equal(text, candidates[0]);
    }
}

function quote(names) {
    return names.length > 0 ? names.map((name) => `"${name}"`).join(', ') : 'none';
}

/**
 * Runs one check and records its outcome without stopping the run.
 * @param {string} name
 * @param {() => Promise<void>} fn
 */
async function check(name, fn) {
    try {
        await fn();
        results.push({ name, ok: true, details: '' });
        console.log(`PASS  ${name}`);
    } catch (error) {
        results.push({ name, ok: false, details: describe(error) });
        console.log(`FAIL  ${name}\n      ${describe(error).replaceAll('\n', '\n      ')}`);
    }
}

/**
 * Prints the outcome, and writes it to the summary of the GitHub job.
 * @returns {Promise<number>} The exit code.
 */
async function report() {
    const failed = results.filter((result) => result.ok === false).length;
    const setupFailed = results.some((result) => result.setup);
    let outcome = `All checks passed in ${browserVersion}.`;
    if (setupFailed) {
        outcome = `The test could not be set up for ${browserVersion}. That says nothing about Tabbard, whose checks did not run.`;
    } else if (failed > 0) {
        outcome = `${failed} check(s) failed in ${browserVersion}.`;
    }
    console.log(`\n${outcome}`);

    if (process.env.GITHUB_STEP_SUMMARY) {
        const cell = (text) => text.replaceAll('|', '\\|').replaceAll('\r', '').replaceAll('\n', '<br>');
        const rows = results.map((result) => {
            const status = result.ok === null ? '⚪ skipped' : result.ok ? '✅ pass' : result.setup ? '⚠️ setup failed' : '❌ fail';
            return `| ${cell(result.name)} | ${status} | ${cell(result.details)} |`;
        });
        const summary = [
            `### Tabbard in ${browserVersion} (${args.browser} ${args.channel})`,
            '',
            `Browser build: ${browserBuild}. Drivers: ${drivers}.`,
            '',
            ...(setupFailed ? [`⚠️ ${outcome}`, ''] : []),
            '| Check | Result | Details |',
            '|---|---|---|',
            ...rows,
            '',
            ''
        ];
        await appendFile(process.env.GITHUB_STEP_SUMMARY, summary.join('\n'));
    }

    if (setupFailed) {
        return EXIT_SETUP_FAILED;
    }
    return failed === 0 && results.length > 0 ? 0 : EXIT_CHECK_FAILED;
}

/**
 * @param {string} name - Name of an installed package.
 * @returns {Promise<string>} Its version.
 */
async function packageVersion(name) {
    try {
        const file = path.join(EXTENSION_DIR, 'node_modules', ...name.split('/'), 'package.json');
        return JSON.parse(await readFile(file, 'utf8')).version;
    } catch {
        return 'of an unknown version';
    }
}

async function installBrowser(name, channel) {
    const browserType = name === 'chrome' ? Browser.CHROME : Browser.FIREFOX;
    const platform = detectBrowserPlatform();
    if (!platform) {
        throw new Error('Browsers cannot be downloaded for this platform; pass --executable instead.');
    }
    const buildId = name === 'firefox' && channel === 'beta'
        ? await firefoxBetaBuildId()
        : await resolveBuildId(browserType, platform, channel);
    browserBuild = `${name} ${buildId} (${channel})`;
    console.log(`Installing ${browserBuild}…`);
    const installed = await install({
        browser: browserType,
        buildId,
        buildIdAlias: channel,
        platform,
        cacheDir: process.env.TABBARD_BROWSER_CACHE ?? path.join(homedir(), '.cache', 'tabbard-browsers')
    });
    return installed.executablePath;
}

// Puppeteer uses FIREFOX_DEVEDITION for Beta too. Developer Edition can ship first,
// when the corresponding Firefox archive doesn't exist yet.
async function firefoxBetaBuildId() {
    const response = await fetch('https://product-details.mozilla.org/1.0/firefox_versions.json', {
        signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!response.ok) {
        throw new Error(`Could not get Firefox Beta release details: HTTP ${response.status}.`);
    }
    const { LATEST_FIREFOX_RELEASED_DEVEL_VERSION: version } = await response.json();
    if (typeof version !== 'string' || !/^\d+\.\d+b\d+$/.test(version)) {
        throw new Error(`Unexpected Firefox Beta version from Mozilla: ${version}.`);
    }
    return `beta_${version}`;
}

function launchBrowser(name, executablePath) {
    if (name === 'chrome') {
        // installExtension() uses the Extensions.loadUnpacked command, which needs a pipe connection.
        return puppeteer.launch({
            browser: 'chrome',
            executablePath,
            headless: false,
            pipe: true,
            enableExtensions: true,
            args: ['--no-first-run', '--no-default-browser-check']
        });
    }
    return puppeteer.launch({
        browser: 'firefox',
        executablePath,
        headless: false,
        // WebDriver BiDi treats extension pages as privileged. Without system access, Firefox
        // refuses to navigate to moz-extension:// URLs (since Firefox 153) and to run scripts
        // in extension pages. The --remote-allow-system-access flag was removed in Firefox 159.
        env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
        extraPrefsFirefox: {
            'extensions.webextensions.uuids': JSON.stringify({ [GECKO_ID]: FIREFOX_EXTENSION_UUID })
        }
    });
}

function startServer() {
    const httpServer = createServer((request, response) => {
        const match = /^\/page\/(\d+)$/.exec(request.url ?? '');
        if (!match) {
            response.writeHead(404).end();
            return;
        }
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(`<!DOCTYPE html><meta charset="utf-8"><title>${pageTitle(match[1])}</title><p>Tabbard test page ${match[1]}</p>`);
    });
    return new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(0, '127.0.0.1', () => resolve(httpServer));
    });
}

function pageTitle(n) {
    // Non-ASCII characters check that the copied text keeps its encoding.
    return `Tabbard test page ${n} – ünïcödé ✓`;
}

/**
 * Rejects if the promise doesn't settle in time. What the promise stands for goes on, but
 * the test no longer waits for it.
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} what - Description for the timeout error.
 * @returns {Promise<T>}
 * @template T
 */
function withDeadline(promise, ms, what) {
    let timer;
    const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${Math.round(ms / 1000)} s waiting for ${what}.`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Calls fn until it returns true. A call that doesn't come back ends with the wait.
 * @param {string} what - Description for the timeout error.
 * @param {() => Promise<boolean>} fn
 * @param {number} [timeoutMs]
 */
async function poll(what, fn, timeoutMs = TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    let lastError;
    for (let remaining = timeoutMs; remaining > 0; remaining = deadline - Date.now()) {
        try {
            if (await withDeadline(fn(), remaining, what)) {
                return;
            }
        } catch (error) {
            lastError = error;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`Timed out waiting for ${what}.${lastError ? ` Last error: ${describe(lastError)}` : ''}`);
}

async function waitForClipboardChange(timeoutMs = TIMEOUT_MS) {
    let text = SENTINEL;
    await poll('the clipboard to change', async () => {
        text = await readClipboard();
        return text !== SENTINEL;
    }, timeoutMs);
    return text;
}

async function readClipboard() {
    const [command, commandArgs] = {
        win32: ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
            '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); [Console]::Out.Write((Get-Clipboard -Raw))']],
        darwin: ['pbpaste', []]
    }[process.platform] ?? ['xclip', ['-selection', 'clipboard', '-out', '-target', 'UTF8_STRING']];

    try {
        const options = { encoding: 'utf8', timeout: CLIPBOARD_TOOL_TIMEOUT_MS, killSignal: 'SIGKILL' };
        return (await execFileAsync(command, commandArgs, options)).stdout;
    } catch (error) {
        if (error.killed) {
            throw new Error(`${command} did not print the clipboard within ${CLIPBOARD_TOOL_TIMEOUT_MS / 1000} s and was stopped.`, { cause: error });
        }
        const stderr = String(error.stderr ?? '').trim();
        const status = error.signal ? `was stopped by ${error.signal}` : `exited with code ${error.code}`;
        throw new Error(`${command} ${status}${stderr ? `: ${stderr}` : '.'}`, { cause: error });
    }
}

function writeClipboard(text) {
    const [command, commandArgs] = {
        win32: ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$input | Set-Clipboard']],
        darwin: ['pbcopy', []]
    }[process.platform] ?? ['xclip', ['-selection', 'clipboard', '-in']];

    return new Promise((resolve, reject) => {
        // xclip keeps running in the background to serve the clipboard, so this waits for the
        // foreground process to exit rather than for its output streams to close. For the same
        // reason the streams are not read: the background process would keep them open.
        const child = spawn(command, commandArgs, { stdio: ['pipe', 'ignore', 'ignore'] });
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error(`${command} did not take the text for the clipboard within ${CLIPBOARD_TOOL_TIMEOUT_MS / 1000} s and was stopped.`));
        }, CLIPBOARD_TOOL_TIMEOUT_MS);
        const finish = (error) => {
            clearTimeout(timer);
            if (error) {
                reject(error);
            } else {
                resolve();
            }
        };
        child.once('error', finish);
        child.once('exit', (code, signal) => {
            if (code === 0) {
                finish();
            } else {
                finish(new Error(signal ? `${command} was stopped by ${signal}.` : `${command} exited with code ${code}.`));
            }
        });
        // A tool that exits early closes its input. Its exit code tells what happened.
        child.stdin.on('error', () => {});
        child.stdin.end(text);
    });
}

function describe(error) {
    return error instanceof Error ? error.message : String(error);
}
