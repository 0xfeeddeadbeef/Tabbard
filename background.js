/*
Copyright (c) 2024 George Chakhidze

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

/*
The offscreen document clipboard code is derived from the "cookbook.offscreen-clipboard-write"
sample, Copyright 2023 Google LLC, licensed under the Apache License, Version 2.0:
https://github.com/GoogleChrome/chrome-extensions-samples/tree/main/functional-samples/cookbook.offscreen-clipboard-write
This file has been changed from that sample. THIRD-PARTY-NOTICES.txt has a copy of the license.
*/

'use strict';

// This script runs as a service worker in Chrome and as an event page in Firefox (see
// "background" in manifest.json), and browsers keep changing what each context may do.
// So it never asks which browser it runs in. It checks for each capability right before
// using it, and falls back to the next way of doing the same thing.

// A `browser` namespace that the browser provides itself returns a promise from every
// asynchronous method. Chrome before 148 only exposes `chrome.*`. Its Manifest V3 methods
// return promises too, except for some `contextMenus` methods in Chrome 121-122; see callMenus().
const HAS_BROWSER_NAMESPACE = Boolean(globalThis.browser);
if (!HAS_BROWSER_NAMESPACE) {
    globalThis.browser = chrome;
}

const MENU_ITEM_ID = 'c49bb168-99b0-479f-b560-30c6b4cc067a';
const TITLE_COPY_ALL = 'Copy all tab URLs'; // Must match "default_title" in manifest.json.
const TITLE_COPY_SELECTED = 'Copy selected tab URLs';
const DEFAULT_OPTIONS = { dontCopyTitles: false, copyOnlyCurrentWindow: false };
const CLIPBOARD_PAGE_PATH = 'clipboard.html';
// Address of the temporary tab that writeViaHelperTab() opens, without the session ID.
const HELPER_TAB_URL = `${browser.runtime.getURL(CLIPBOARD_PAGE_PATH)}?session=`;
const ERROR_BADGE_TEXT = '!';
const ERROR_BADGE_COLOR = '#d93025';
const STRATEGY_TIMEOUT_MS = 10_000;
// Strategies that open a page need time to load it before they can copy.
const PAGE_STRATEGY_TIMEOUT_MS = 25_000;
// Neither gathering diagnostics nor saving and showing the outcome may hold up the next copy indefinitely.
const BOOKKEEPING_TIMEOUT_MS = 2_000;
const ENVIRONMENT = typeof document === 'undefined' ? 'service worker' : 'document';

// What the toolbar button says about the last copy.
const FAILURE_NONE = 'none';
const FAILURE_SAVED = 'saved'; // It failed, and the options page shows the details.
const FAILURE_UNSAVED = 'unsaved'; // It failed, and the details could not be saved either.
const TITLE_HINTS = {
    [FAILURE_NONE]: '',
    [FAILURE_SAVED]: '\nThe last copy failed. Open the Tabbard options for details.',
    [FAILURE_UNSAVED]: '\nThe last copy failed, and its details could not be saved. Click to try again.'
};

// Firefox offers the same API as `browser.menus` too, but that name needs the "menus" permission.
const menus = browser.contextMenus ?? browser.menus;

/**
 * One try of one clipboard strategy. A strategy that is still busy when its time is up must
 * not carry on later, when a newer copy may already be on the clipboard, so every step that
 * waits for the browser goes through untilAborted().
 * @typedef {object} Attempt
 * @property {AbortSignal} signal - Aborted when the time is up. Its reason is the error to report.
 * @property {number} [windowId] - Window where the user clicked.
 * @property {string} stage - What the strategy is doing, for the timeout message.
 * @property {boolean} sent - Whether the text has been handed over for copying. From then on
 *     a missing answer means an unknown outcome instead of a failure.
 */

/**
 * Ways to write to the clipboard, in order of preference. Each one is tried only if its
 * API exists, and the next one is tried if it fails. A strategy that copies through a page
 * resolves with the name of the method that the page used.
 * @type {{name: string, timeoutMs: number, isAvailable: () => boolean,
 *     write: (text: string, attempt: Attempt) => Promise<string | void>}[]}
 */
const CLIPBOARD_STRATEGIES = [
    {
        // Firefox event page. Also extension service workers, if browsers ever expose the API there.
        name: 'clipboard-api',
        timeoutMs: STRATEGY_TIMEOUT_MS,
        isAvailable: () => typeof globalThis.navigator?.clipboard?.writeText === 'function',
        write: writeViaClipboardApi
    },
    {
        // Any background context with a DOM, if the Clipboard API is missing or refuses to write.
        name: 'exec-command',
        timeoutMs: STRATEGY_TIMEOUT_MS,
        isAvailable: () => typeof globalThis.document?.execCommand === 'function',
        write: writeViaExecCommand
    },
    {
        // Chrome: service workers have no DOM, so an invisible offscreen document does the copy.
        name: 'offscreen-document',
        timeoutMs: PAGE_STRATEGY_TIMEOUT_MS,
        isAvailable: () => typeof browser.offscreen?.createDocument === 'function',
        write: writeViaOffscreenDocument
    },
    {
        // Last resort, for example a service worker without offscreen documents: an inactive tab.
        name: 'helper-tab',
        timeoutMs: PAGE_STRATEGY_TIMEOUT_MS,
        isAvailable: () => typeof browser.tabs?.create === 'function',
        write: writeViaHelperTab
    }
];

// Caches only. The background context can be stopped between events at any time.
let lastMenuTitle;
let lastActionTitle;
let failure; // One of the FAILURE_ values, or undefined until it is read or set.
let failureRead; // The read in progress, shared by the title updates that wait for it.
let errorUpdate; // Latest request to save, clear or dismiss a failure, including a write still in progress.
let presentation = Promise.resolve(); // Shared while showing `failure`; cleared if the update fails.
let focusedWindowId; // Window whose selection the titles describe, or undefined until known.
let titleUpdate = 0; // Number of the newest title update. Older ones that finish later are dropped.
let lineBreak;
let preferredStrategy;
// Copies finish one at a time, in the order of the clicks.
let copyQueue = Promise.resolve();
// Chrome allows one offscreen document, so it is opened and closed one step at a time.
let offscreenSteps = Promise.resolve();
const clipboardPageWaiters = new Map();
// Tabs opened by writeViaHelperTab(). Browsers don't reuse tab IDs, so the IDs are kept.
const helperTabIds = new Set();
const openingHelpers = new Map(); // Session to window and provisional tab ID, until tabs.create answers.

const writeBadgeText = latestWriter((text) => browser.action.setBadgeText({ text }), 'updating the badge');
const writeActionTitle = latestWriter((title) => browser.action.setTitle({ title }), 'updating the toolbar title');
const writeMenuTitle = latestWriter((title) => callMenus('update', MENU_ITEM_ID, { title }), 'updating the menu title');
const writeErrorRecord = latestWriter(storeErrorRecord, 'updating the copy error record');

// Listeners are registered synchronously at the top level, so that their events can start
// the background context. The toolbar button goes first, and a missing optional API only
// disables its own feature instead of stopping the whole script.

listen(browser.action?.onClicked, 'action.onClicked', (tab) => {
    runCopy(tab);
});

listen(menus?.onClicked, 'contextMenus.onClicked', (info, tab) => {
    if (info.menuItemId === MENU_ITEM_ID) {
        runCopy(tab);
    }
});

listen(browser.runtime.onInstalled, 'runtime.onInstalled', () => {
    initialize({ createMenu: true }).catch(console.error);
});

listen(browser.runtime.onStartup, 'runtime.onStartup', () => {
    initialize({ createMenu: false }).catch(console.error);
});

listen(browser.runtime.onMessage, 'runtime.onMessage', handleMessage);

listen(browser.tabs?.onCreated, 'tabs.onCreated', (tab) => {
    if (openingHelpers.size === 0 || tab.active) {
        return;
    }
    // Firefox can announce the tab before either tabs.create or clipboard.html answers.
    // Its temporary title may already name the session, even while the URL is blank.
    const blank = tab.url === 'about:blank' && !tab.pendingUrl;
    for (const [session, opening] of openingHelpers) {
        if (opening.windowId !== tab.windowId) {
            continue;
        }
        const url = HELPER_TAB_URL + session;
        if (tab.url === url || tab.pendingUrl === url || (blank && tab.title?.includes(session))) {
            helperTabIds.add(tab.id);
            openingHelpers.delete(session);
            return;
        }
        // Only the active attempt can claim a new, still unidentified blank tab.
        // Keep that ID for queued snapshots, but never claim another after timeout.
        if (blank && tab.status === 'loading' && opening.tabId === undefined && clipboardPageWaiters.has(session)) {
            opening.tabId = tab.id;
        }
    }
});

listen(browser.storage?.onChanged, 'storage.onChanged', (changes, areaName) => {
    if (areaName !== 'local' || !('lastError' in changes)) {
        return;
    }
    // Storage can change before the call replies. Update only the display here:
    // a removal notification cannot identify which remove() finished.
    const saved = changes.lastError.newValue;
    if (saved?.id && saved.id === errorUpdate?.record?.id) {
        showFailure(FAILURE_SAVED).catch(console.error);
    } else if (saved === undefined && errorUpdate?.record === null && !errorUpdate.rejected) {
        showFailure(FAILURE_NONE).catch(console.error);
    }
});

// The titles describe the selection of the focused window, which changes with the window.
const tracksFocus = listen(browser.windows?.onFocusChanged, 'windows.onFocusChanged', (windowId) => {
    // Without a window, another application has the focus, and the last window still counts.
    if (windowId !== browser.windows.WINDOW_ID_NONE) {
        focusedWindowId = windowId;
        refreshTitles().catch(console.error);
    }
});

listen(browser.tabs?.onHighlighted, 'tabs.onHighlighted', ({ windowId, tabIds }) => {
    if (windowId === focusedWindowId) {
        titleUpdate += 1;
        setTitles(getTitle(tabIds.length), titleUpdate).catch(console.error);
    } else {
        // A selection in another window doesn't change what a click in the focused window
        // copies. But the focus may also have moved without an event, so the browser is asked
        // which window has it, instead of trusting either this event or the last focus event.
        focusedWindowId = undefined;
        refreshTitles().catch(console.error);
    }
});

/**
 * Adds an event listener if the browser has the event.
 * @param {object | undefined} event
 * @param {string} name - Event name for the log.
 * @param {Function} listener
 * @returns {boolean} Whether the listener was added.
 */
function listen(event, name, listener) {
    if (typeof event?.addListener !== 'function') {
        console.warn(`Tabbard: ${name} is not available in this browser. The feature that needs it is off.`);
        return false;
    }
    try {
        event.addListener(listener);
        return true;
    } catch (error) {
        console.error(`Tabbard: could not listen to ${name}.`, error);
        return false;
    }
}

/**
 * Handles messages from Tabbard's own pages.
 * @returns {true | undefined} `true` when the reply is sent asynchronously.
 */
function handleMessage(message, sender, sendResponse) {
    if (message?.target !== 'background' || !isOwnPage(sender)) {
        return undefined;
    }
    switch (message.type) {
        case 'clipboard-page-ready':
            if (sender.tab && sender.url === HELPER_TAB_URL + message.session && openingHelpers.delete(message.session)) {
                helperTabIds.add(sender.tab.id);
            }
            clipboardPageWaiters.get(message.session)?.();
            return undefined;
        case 'get-diagnostics':
            sendResponse({
                environment: ENVIRONMENT,
                strategies: getAvailableStrategies().map((strategy) => strategy.name)
            });
            return undefined;
        case 'dismiss-copy-error':
            dismissCopyError(message.id).then(
                () => sendResponse({ ok: true }),
                (error) => sendResponse({ ok: false, error: describeError(error) })
            );
            return true;
        case 'copy-tabs':
            // Lets the automated browser tests copy as if the user clicked in the sender's window,
            // optionally with one specific clipboard strategy to check that each fallback works.
            runCopy(sender.tab, { strategy: message.strategy }).then(sendResponse);
            return true;
        default:
            return undefined;
    }
}

/**
 * @param {object} sender - `runtime.MessageSender`.
 * @returns {boolean} Whether the message comes from a page of this extension.
 */
function isOwnPage(sender) {
    return sender.id === browser.runtime.id
        && typeof sender.url === 'string'
        && sender.url.startsWith(browser.runtime.getURL(''));
}

/**
 * Brings the context menu item, both titles and the error badge up to date after an
 * install, an update or a browser start. Menu items keep their last title across browser
 * restarts, but the toolbar button tooltip and badge go back to their defaults.
 * @param {{createMenu: boolean}} options
 * @returns {Promise<void>}
 */
async function initialize({ createMenu }) {
    if (createMenu) {
        // A problem with the menu must not keep the badge and the tooltip from coming back.
        await createContextMenu().catch((error) => {
            console.error('Tabbard could not create its context menu item.', error);
        });
    }
    await showFailure(await getFailure(), { force: true });
}

/**
 * Creates the context menu item from scratch.
 * `runtime.onInstalled` also fires after browser updates, when the persisted item already
 * exists, so the old item is removed first.
 * @returns {Promise<void>}
 */
async function createContextMenu() {
    if (!menus) {
        return;
    }
    await callMenus('removeAll');
    const item = { id: MENU_ITEM_ID, title: TITLE_COPY_ALL };
    if (supportsTabContext()) {
        try {
            await createMenuItem({ ...item, contexts: ['tab', 'page'] });
            return;
        } catch (error) {
            console.warn('Tabbard: no menu item on tabs in this browser, only on pages.', error);
        }
    }
    await createMenuItem({ ...item, contexts: ['page'] });
}

/**
 * Promise wrapper for `contextMenus.create()`, which reports errors only to its callback.
 * @param {object} properties - Properties of the new menu item.
 * @returns {Promise<void>}
 */
function createMenuItem(properties) {
    return new Promise((resolve, reject) => {
        menus.create(properties, menuCallback(resolve, reject));
    });
}

/**
 * Calls a `contextMenus` method that reports its outcome asynchronously.
 * Chrome 121-122 return nothing from `removeAll()` and `update()` and report the outcome
 * only to a callback. So `chrome.*` gets one call with a callback, which every Chrome
 * version accepts, and a `browser` namespace of the browser's own gets a call for a promise.
 * @param {'removeAll' | 'update'} method
 * @param {...unknown} args
 * @returns {Promise<void>}
 */
function callMenus(method, ...args) {
    return new Promise((resolve, reject) => {
        if (HAS_BROWSER_NAMESPACE) {
            resolve(menus[method](...args));
        } else {
            menus[method](...args, menuCallback(resolve, reject));
        }
    });
}

/**
 * @param {() => void} resolve
 * @param {(error: Error) => void} reject
 * @returns {() => void} Callback for a `contextMenus` method that settles a promise.
 */
function menuCallback(resolve, reject) {
    return () => {
        const error = browser.runtime.lastError;
        if (error) {
            reject(new Error(error.message));
        } else {
            resolve();
        }
    };
}

/**
 * Determines whether menu items can be added to the tab strip's context menu.
 * Firefox and Chrome 150+ support the 'tab' context; older Chromium rejects unknown contexts.
 * Browsers that don't list their contexts get a try, see createContextMenu().
 * @returns {boolean}
 */
function supportsTabContext() {
    const types = menus.ContextType;
    return !types || Object.values(types).includes('tab');
}

/**
 * Returns the title that describes what a click copies.
 * @param {number} highlightedCount - Number of highlighted tabs in the window.
 * @returns {string}
 */
function getTitle(highlightedCount) {
    return highlightedCount > 1 ? TITLE_COPY_SELECTED : TITLE_COPY_ALL;
}

/**
 * Updates both titles from the selection in the focused window, which it asks the browser for.
 * @returns {Promise<void>}
 */
async function refreshTitles() {
    titleUpdate += 1;
    const update = titleUpdate;
    const windowQuery = focusedWindowId === undefined ? { lastFocusedWindow: true } : { windowId: focusedWindowId };
    let highlighted;
    try {
        highlighted = await withTimeout(browser.tabs.query({ ...windowQuery, highlighted: true }),
            BOOKKEEPING_TIMEOUT_MS, 'Timed out reading the selection for the toolbar title.');
    } catch (error) {
        if (update === titleUpdate) {
            focusedWindowId = undefined; // The window may be gone. Ask for the focused one next time.
        }
        throw error;
    }
    if (update !== titleUpdate) {
        return; // A newer event describes the selection better than this answer.
    }
    // Without focus events, the focused window has to be asked for every time.
    if (tracksFocus) {
        focusedWindowId ??= highlighted[0]?.windowId;
    }
    await setTitles(getTitle(highlighted.length), update);
}

/**
 * Shows the selection title in the context menu item, and in the toolbar button tooltip
 * together with a hint while the last copy has failed.
 * `tabs.onHighlighted` fires on every tab switch, so titles that didn't change are skipped.
 * @param {string} selectionTitle
 * @param {number} update - Number of this title update, see `titleUpdate`.
 * @returns {Promise<void>}
 */
async function setTitles(selectionTitle, update) {
    const actionTitle = selectionTitle + TITLE_HINTS[await getFailure()];
    if (update !== titleUpdate) {
        return; // A newer update started while this one waited for the failure state.
    }
    const updates = [];

    if (menus && selectionTitle !== lastMenuTitle) {
        lastMenuTitle = selectionTitle;
        updates.push(writeMenuTitle(selectionTitle).catch((error) => {
            if (lastMenuTitle === selectionTitle) {
                lastMenuTitle = undefined; // Retry on the next event.
            }
            throw error;
        }));
    }
    if (actionTitle !== lastActionTitle) {
        lastActionTitle = actionTitle;
        updates.push(writeActionTitle(actionTitle).catch((error) => {
            if (lastActionTitle === actionTitle) {
                lastActionTitle = undefined; // Retry on the next event.
            }
            throw error;
        }));
    }

    await Promise.all(updates);
}

/**
 * Reads values from storage. The first read of a background context also learns whether the
 * last copy failed, without another trip to storage.
 * @param {object} defaults - Keys to read, with the values for missing keys.
 * @returns {Promise<object>}
 */
async function readStorage(defaults) {
    if (failure !== undefined) {
        return browser.storage.local.get(defaults);
    }
    const [stored, badgeText] = await Promise.all([
        browser.storage.local.get({ ...defaults, lastError: null }),
        // A failure whose details could not be saved shows only on the toolbar button.
        Promise.resolve().then(() => browser.action.getBadgeText({})).catch(() => '')
    ]);
    if (failure === undefined) { // Otherwise an event arrived meanwhile, and it is newer.
        if (stored.lastError !== null) {
            failure = FAILURE_SAVED;
        } else {
            failure = badgeText === ERROR_BADGE_TEXT ? FAILURE_UNSAVED : FAILURE_NONE;
        }
        if (failure === FAILURE_SAVED && badgeText !== ERROR_BADGE_TEXT) {
            presentation = undefined; // A previous background context didn't get the badge onto the button.
        }
    }
    return stored;
}

/**
 * @returns {Promise<string>} One of the FAILURE_ values. Read once per background lifetime,
 *     then kept current by showFailure().
 */
async function getFailure() {
    if (failure === undefined) {
        failureRead ??= withTimeout(readStorage({}), BOOKKEEPING_TIMEOUT_MS, 'Timed out reading the copy error.').finally(() => {
            failureRead = undefined;
        });
        await failureRead;
    }
    return failure;
}

/**
 * Shows or hides the error badge and the tooltip hint. Nothing happens if they already show
 * this state, as when `storage.onChanged` repeats what a copy has just shown.
 * @param {string} next - One of the FAILURE_ values.
 * @param {{force?: boolean}} [options] - `force` also shows a state that looks unchanged,
 *     because a browser start resets the toolbar button.
 * @returns {Promise<void>}
 */
async function showFailure(next, { force = false } = {}) {
    if (force) {
        lastMenuTitle = undefined;
        lastActionTitle = undefined;
    } else if (next === failure && presentation) {
        await presentation;
        return;
    }
    failure = next;
    const badge = next === FAILURE_NONE
        ? writeBadgeText('')
        : Promise.all([
            withTimeout(browser.action.setBadgeBackgroundColor({ color: ERROR_BADGE_COLOR }),
                BOOKKEEPING_TIMEOUT_MS, 'Timed out setting the badge color.'),
            writeBadgeText(ERROR_BADGE_TEXT)
        ]);
    const update = Promise.all([badge, refreshTitles()]);
    presentation = update;
    try {
        await update;
    } catch (error) {
        if (presentation === update) {
            presentation = undefined; // Retry even if the next copy has the same outcome.
        }
        throw error;
    }
}

/**
 * Copies the tabs and records the outcome. A failure is saved for the options page and
 * shown on the toolbar button; a success clears an earlier failure.
 * @param {object} [tab] - Tab where the toolbar button or the menu item was clicked.
 * @param {{strategy?: string}} [options] - Forces one clipboard strategy. Used by tests only,
 *     so the outcome isn't recorded.
 * @returns {Promise<{ok: boolean, environment: string, strategy?: string, method?: string,
 *     error?: string}>}
 */
function runCopy(tab, { strategy: forcedStrategy } = {}) {
    // The tabs are read right away, so the copy has them as they were at the click, however
    // long earlier copies still take. Everything else waits for its turn, because the
    // clipboard and the recorded outcome must end up as the last click left them.
    const capture = withTimeout(captureTabs(tab), STRATEGY_TIMEOUT_MS, 'The browser did not list its tabs in time.');
    capture.catch(() => {}); // finishCopy() reports the error when its turn comes.
    const result = copyQueue.then(() => finishCopy(capture, forcedStrategy));
    copyQueue = result.catch(() => {});
    return result;
}

/**
 * Second half of runCopy(), which runs for one copy at a time.
 * @param {Promise<object>} capture - Result of captureTabs().
 * @param {string} [forcedStrategy] - Name of the only clipboard strategy to try.
 * @returns {Promise<object>} The result of runCopy().
 */
async function finishCopy(capture, forcedStrategy) {
    let written;
    try {
        const captured = await capture;
        written = await writeToClipboard(formatTabs(captured), captured.windowId, forcedStrategy);
    } catch (error) {
        console.error('Tabbard could not copy the tabs.', error);
        if (!forcedStrategy) {
            await recordCopyError(error).catch(console.error);
        }
        return { ok: false, environment: ENVIRONMENT, error: describeError(error) };
    }

    if (!forcedStrategy) {
        await clearCopyError().catch(console.error);
    }
    return { ok: true, environment: ENVIRONMENT, ...written };
}

/**
 * Reads the options and the tabs to copy: the selected tabs, the current window's tabs, or
 * all tabs.
 * @param {object} [clickedTab] - Tab where the toolbar button or the menu item was clicked.
 *     `contextMenus.onClicked` doesn't always provide one.
 * @returns {Promise<{tabs: object[], eol: string, dontCopyTitles: boolean, windowId: number}>}
 */
async function captureTabs(clickedTab) {
    const [options, eol, clicked] = await Promise.all([
        readStorage(DEFAULT_OPTIONS),
        getLineBreak(),
        readClickedWindow(clickedTab)
    ]);

    let tabs;
    if (clicked.highlighted.length > 1) {
        // A multi-tab selection always belongs to a single window, and takes precedence.
        tabs = clicked.highlighted;
    } else if (options.copyOnlyCurrentWindow) {
        tabs = clicked.tabs ?? (await browser.windows.get(clicked.id, { populate: true })).tabs ?? [];
    } else {
        const windows = await browser.windows.getAll({ populate: true });
        tabs = windows.flatMap((win) => win.tabs ?? []);
    }
    return { tabs, eol, dontCopyTitles: options.dontCopyTitles, windowId: clicked.id };
}

/**
 * Finds the window where the user clicked and its highlighted tabs. Only those are asked for
 * if the click names its window: a selection needs no other tab, and a copy of all windows
 * lists this window's tabs anyway.
 * @param {object} [clickedTab]
 * @returns {Promise<{id: number, highlighted: object[], tabs?: object[]}>} `tabs` has all
 *     tabs of the window, if the browser had to be asked for the window itself.
 */
async function readClickedWindow(clickedTab) {
    const windowId = clickedTab?.windowId;
    if (Number.isInteger(windowId) && windowId >= 0) {
        const highlighted = await browser.tabs.query({ windowId, highlighted: true });
        return { id: windowId, highlighted: highlighted.sort((a, b) => a.index - b.index) };
    }
    const win = await browser.windows.getLastFocused({ populate: true });
    const tabs = win.tabs ?? [];
    return { id: win.id, highlighted: tabs.filter((tab) => tab.highlighted), tabs };
}

/**
 * Turns the tabs into the text to copy.
 * @param {{tabs: object[], eol: string, dontCopyTitles: boolean}} captured
 * @returns {string}
 * @throws {Error} If no tab has an address, so that the clipboard keeps its content and the
 *     user learns that nothing was copied.
 */
function formatTabs({ tabs, eol, dontCopyTitles }) {
    const entries = [];
    for (const tab of tabs) {
        // `url` stays empty until a navigation commits; Chrome has the target in `pendingUrl` meanwhile.
        const url = tab.url || tab.pendingUrl;
        // A tab without an address is left out, and so is its line break.
        if (url && !isHelperTab(tab)) {
            entries.push(dontCopyTitles ? url : `${tab.title ?? ''}${eol}${url}`);
        }
    }
    if (entries.length === 0) {
        throw new Error('There was nothing to copy: the browser gave no address for any of the tabs.');
    }
    return entries.join(dontCopyTitles ? eol : eol + eol);
}

/**
 * @param {object} tab
 * @returns {boolean} Whether this is a tab that writeViaHelperTab() opened for an earlier
 *     copy, which was still open when the tabs were read. Other extension pages are tabs
 *     like any other.
 */
function isHelperTab(tab) {
    if (tab.url === 'about:blank' && !tab.pendingUrl && tab.status === 'loading') {
        for (const opening of openingHelpers.values()) {
            if (tab.id === opening.tabId) {
                return true;
            }
        }
    }
    return helperTabIds.has(tab.id)
        || [tab.url, tab.pendingUrl].some((url) => typeof url === 'string' && url.startsWith(HELPER_TAB_URL));
}

/**
 * Returns the line break of the user's platform: CRLF on Windows, LF elsewhere.
 * @returns {Promise<string>}
 */
async function getLineBreak() {
    if (!lineBreak) {
        const { os } = await browser.runtime.getPlatformInfo();
        lineBreak = os === 'win' ? '\r\n' : '\n';
    }
    return lineBreak;
}

/**
 * @returns {object[]} The clipboard strategies whose APIs exist in this context.
 */
function getAvailableStrategies() {
    return CLIPBOARD_STRATEGIES.filter((strategy) => strategy.isAvailable());
}

/**
 * Tries the available clipboard strategies until one works, starting with the one that
 * worked last time in this background context.
 * @param {string} text
 * @param {number} [windowId] - Window where the user clicked.
 * @param {string} [forcedStrategy] - Name of the only strategy to try.
 * @returns {Promise<{strategy: string, method?: string}>} The strategy that worked, and the
 *     method that its page used.
 */
async function writeToClipboard(text, windowId, forcedStrategy) {
    const strategies = getAvailableStrategies()
        .filter((strategy) => !forcedStrategy || strategy.name === forcedStrategy)
        .sort((a, b) => (b.name === preferredStrategy) - (a.name === preferredStrategy));

    const errors = [];
    let unconfirmed = false;
    for (const strategy of strategies) {
        const attempt = startAttempt(strategy, windowId);
        let method;
        try {
            method = await strategy.write(text, attempt);
        } catch (error) {
            // Only a strategy that ran out of time after it sent the text may still have copied it.
            unconfirmed ||= attempt.sent && error === attempt.signal.reason;
            errors.push(new Error(`${strategy.name}: ${error?.message ?? error}`, { cause: error }));
            continue;
        } finally {
            attempt.finish();
        }
        if (errors.length > 0) {
            console.warn(`Tabbard: copied with "${strategy.name}" after other methods failed.`, errors);
        }
        if (!forcedStrategy) {
            preferredStrategy = strategy.name;
        }
        return { strategy: strategy.name, method: method ?? undefined };
    }

    let message = 'This browser offers no clipboard method that Tabbard can use.';
    if (unconfirmed) {
        message = 'No clipboard method confirmed the copy. One that did not answer in time may have copied the tabs anyway.';
    } else if (strategies.length > 0) {
        message = 'Every clipboard method failed.';
    }
    throw new AggregateError(errors, message);
}

/**
 * Starts the clock of one try of a strategy.
 * @param {{timeoutMs: number}} strategy
 * @param {number} [windowId] - Window where the user clicked.
 * @returns {Attempt & {finish: () => void}} `finish()` stops the clock.
 */
function startAttempt(strategy, windowId) {
    const controller = new AbortController();
    const attempt = { signal: controller.signal, windowId, stage: 'starting', sent: false };
    const timer = setTimeout(() => {
        // A write that is already under way can't be taken back, so its outcome stays open.
        controller.abort(new Error(attempt.sent
            ? 'No answer in time. The text may have been copied anyway.'
            : `Timed out while ${attempt.stage}.`));
    }, strategy.timeoutMs);
    attempt.finish = () => clearTimeout(timer);
    return attempt;
}

/**
 * Waits for a step of a strategy, but no longer than the attempt lasts. The step itself
 * can't be stopped; whatever it does after the attempt has ended is ignored here, so the
 * caller must not use or leave behind what a late step created.
 * @param {Promise<T>} promise
 * @param {AbortSignal} signal - Signal of the attempt.
 * @returns {Promise<T>}
 * @template T
 */
function untilAborted(promise, signal) {
    return new Promise((resolve, reject) => {
        const abandon = () => reject(signal.reason);
        if (signal.aborted) {
            abandon();
        } else {
            signal.addEventListener('abort', abandon, { once: true });
        }
        Promise.resolve(promise).then(resolve, reject).finally(() => {
            signal.removeEventListener('abort', abandon);
        });
    });
}

/**
 * Rejects if the promise doesn't settle in time.
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} message
 * @returns {Promise<T>}
 * @template T
 */
function withTimeout(promise, ms, message) {
    let timer;
    const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * The browser can't cancel a write that times out. If it finishes after a newer write
 * has started, put the newest value back without making the copy queue wait for it.
 * @param {(value: T) => Promise<void>} write
 * @param {string} description
 * @returns {(value: T) => Promise<void>}
 * @template T
 */
function latestWriter(write, description) {
    let latest;
    return async function update(value) {
        latest = value;
        const done = write(value).then(() => {
            if (value !== latest) {
                update(latest).catch(console.error);
            }
        });
        await withTimeout(done, BOOKKEEPING_TIMEOUT_MS, `Timed out ${description}.`);
    };
}

/**
 * Copies with the Clipboard API of this context.
 * @param {string} text
 * @param {Attempt} attempt
 * @returns {Promise<void>}
 */
async function writeViaClipboardApi(text, attempt) {
    attempt.sent = true;
    await untilAborted(navigator.clipboard.writeText(text), attempt.signal);
}

/**
 * Copies through a temporary <textarea> in this context's own document.
 * @param {string} text
 * @returns {Promise<void>}
 */
async function writeViaExecCommand(text) {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    (document.body ?? document.documentElement).append(textarea);
    try {
        textarea.select();
        if (!document.execCommand('copy')) {
            throw new Error('document.execCommand("copy") returned false.');
        }
    } finally {
        textarea.remove();
    }
}

/**
 * Copies through clipboard.html opened as an offscreen document, then closes the document.
 * @param {string} text
 * @param {Attempt} attempt
 * @returns {Promise<string>} Name of the method that the document used.
 */
async function writeViaOffscreenDocument(text, attempt) {
    const session = crypto.randomUUID();
    attempt.stage = 'opening the offscreen document';
    await untilAborted(queueOffscreenStep(() => openOffscreenDocument(session, attempt.signal)), attempt.signal);
    try {
        return await sendToClipboardPage(text, session, attempt);
    } finally {
        // Not awaited: the copy has its outcome, which a slow or failed close must not change.
        // The next attempt that needs the document waits for this step instead.
        queueOffscreenStep(() => browser.offscreen.closeDocument()).catch(console.error);
    }
}

/**
 * Runs a step that opens or closes the offscreen document after all earlier steps, including
 * those of attempts that have given up. A document is therefore always closed by the attempt
 * that opened it, before the next attempt opens its own.
 * @param {() => Promise<void>} step
 * @returns {Promise<void>}
 */
function queueOffscreenStep(step) {
    const result = offscreenSteps.then(step);
    offscreenSteps = result.catch(() => {});
    return result;
}

/**
 * Opens clipboard.html as the offscreen document. Runs as a step of queueOffscreenStep().
 * @param {string} session
 * @param {AbortSignal} signal - Signal of the attempt that wants the document.
 * @returns {Promise<void>}
 */
async function openOffscreenDocument(session, signal) {
    if (signal.aborted) {
        return; // The attempt gave up while it waited for earlier steps.
    }
    const options = {
        url: `${CLIPBOARD_PAGE_PATH}?offscreen&session=${session}`,
        reasons: [browser.offscreen.Reason?.CLIPBOARD ?? 'CLIPBOARD'],
        justification: 'Write text to the clipboard.'
    };
    try {
        await browser.offscreen.createDocument(options);
    } catch (error) {
        // Only one offscreen document may exist. One is left over if the service worker was
        // stopped before it could close it, so close that one and try again.
        if (signal.aborted || !(await hasOffscreenDocument())) {
            throw error;
        }
        await browser.offscreen.closeDocument().catch(() => {
            throw error;
        });
        await browser.offscreen.createDocument(options);
    }
    if (signal.aborted) {
        // The attempt gave up while the document was opening, so nothing else would close it.
        await browser.offscreen.closeDocument();
    }
}

/**
 * @returns {Promise<boolean>} Whether an offscreen document is open. Also true if the
 *     browser can't tell, because closing a document that isn't there merely fails.
 */
async function hasOffscreenDocument() {
    if (typeof browser.runtime.getContexts !== 'function') {
        return true;
    }
    const contexts = await browser.runtime.getContexts({
        contextTypes: [browser.runtime.ContextType?.OFFSCREEN_DOCUMENT ?? 'OFFSCREEN_DOCUMENT']
    });
    return contexts.length > 0;
}

/**
 * Copies through clipboard.html opened in an inactive tab, then closes the tab.
 * @param {string} text
 * @param {Attempt} attempt
 * @returns {Promise<string>} Name of the method that the tab used.
 */
async function writeViaHelperTab(text, attempt) {
    const session = crypto.randomUUID();
    // Waits from before the tab exists, so that a page that loads fast can't announce itself too early.
    const ready = waitForClipboardPage(session);
    attempt.stage = 'opening the helper tab';
    const tabId = openHelperTab(session, attempt.windowId);
    try {
        await untilAborted(tabId, attempt.signal);
        attempt.stage = 'waiting for the helper tab to load';
        await untilAborted(ready.promise, attempt.signal);
        return await sendToClipboardPage(text, session, attempt);
    } finally {
        ready.cancel();
        // Not awaited: the copy has its outcome, which a slow or failed close must not change.
        // This also closes a tab that only finishes opening after the attempt has given up.
        // A tab that failed to open has nothing to close, and its error is already reported.
        tabId.then((id) => browser.tabs.remove(id), () => {}).catch(console.error);
    }
}

/**
 * Opens clipboard.html in an inactive tab and remembers the tab, see isHelperTab().
 * @param {string} session
 * @param {number} [windowId] - Window for the tab. Without it, the browser picks the window.
 * @returns {Promise<number>} ID of the tab.
 */
async function openHelperTab(session, windowId) {
    openingHelpers.set(session, { windowId });
    try {
        const tab = await browser.tabs.create({
            url: HELPER_TAB_URL + session,
            active: false,
            ...(windowId === undefined ? {} : { windowId })
        });
        helperTabIds.add(tab.id);
        return tab.id;
    } finally {
        openingHelpers.delete(session);
    }
}

/**
 * Waits for the 'clipboard-page-ready' message of the helper tab with this session. The
 * promise never rejects; the attempt's clock limits the wait.
 * @param {string} session
 * @returns {{promise: Promise<void>, cancel: () => void}}
 */
function waitForClipboardPage(session) {
    const promise = new Promise((resolve) => {
        clipboardPageWaiters.set(session, resolve);
    });
    return { promise, cancel: () => clipboardPageWaiters.delete(session) };
}

/**
 * Sends text to clipboard.html and waits for its reply.
 * @param {string} text
 * @param {string} session - Identifies this particular tab or offscreen document.
 * @param {Attempt} attempt
 * @returns {Promise<string>} Name of the method that the page used.
 */
async function sendToClipboardPage(text, session, attempt) {
    attempt.signal.throwIfAborted(); // Text of an attempt that is over must never be sent.
    attempt.sent = true;
    const reply = await untilAborted(browser.runtime.sendMessage({
        target: 'clipboard-page',
        type: 'copy-data-to-clipboard',
        session,
        data: text
    }), attempt.signal);
    if (reply?.ok !== true) {
        throw new Error(`The clipboard page could not copy: ${reply?.error ?? 'no reply'}.`);
    }
    return reply.method;
}

/**
 * Dismiss only the report the user saw. After a restart, a rejected write or a
 * removal that may still be pending, check which report is actually in storage.
 * @param {string | null} id - Older reports have no ID.
 * @returns {Promise<void>}
 */
async function dismissCopyError(id) {
    const update = errorUpdate;
    let record = update?.record;
    if (!record || update.rejected) {
        const stored = await withTimeout(browser.storage.local.get({ lastError: null }),
            BOOKKEEPING_TIMEOUT_MS, 'Timed out reading the copy error.');
        record = stored.lastError;
    }
    if (update !== errorUpdate || (record && (record.id ?? null) !== id)) {
        throw new Error('The copy error has changed.');
    }
    if (record) {
        if (failure === FAILURE_NONE) {
            presentation = undefined; // Storage disagrees with the cached toolbar state.
        }
        await writeErrorRecord(null);
    }
}

/**
 * Copies and dismissals share one writer. Record the intent before touching storage so
 * even a write that finishes before the removal notification respects the dismissal.
 * @param {object | null} record - Null to remove the record.
 * @returns {Promise<void>}
 */
async function storeErrorRecord(record) {
    const update = { record };
    errorUpdate = update;
    try {
        if (record === null) {
            await browser.storage.local.remove('lastError');
        } else {
            await browser.storage.local.set({ lastError: record });
        }
    } catch (error) {
        update.rejected = true;
        throw error;
    }
    if (errorUpdate.record === record) {
        showFailure(record === null ? FAILURE_NONE : FAILURE_SAVED).catch(console.error);
    }
}

/**
 * Saves a failed copy for the options page, which offers to report it, and shows it on the
 * toolbar button. Tabbard puts diagnostics into the record, never tab titles or URLs, and
 * the record stays on the device until the user opens the report link.
 * @param {unknown} error
 * @returns {Promise<void>}
 */
async function recordCopyError(error) {
    const [browserName, os] = await Promise.all([
        withTimeout(describeBrowser(), BOOKKEEPING_TIMEOUT_MS, 'Timed out.').catch(() => navigator.userAgent),
        withTimeout(describePlatform(), BOOKKEEPING_TIMEOUT_MS, 'Timed out.').catch(() => 'unknown')
    ]);
    const lastError = {
        id: crypto.randomUUID(),
        time: new Date().toISOString(),
        message: describeError(error),
        extensionVersion: browser.runtime.getManifest().version,
        browser: browserName,
        os,
        environment: ENVIRONMENT
    };
    try {
        await writeErrorRecord(lastError);
    } catch (storageError) {
        console.error('Tabbard could not save the details of the failed copy.', storageError);
        // The options page may still have the details of an earlier failure. Without any,
        // the tooltip must not send the user there.
        const previous = await getFailure().catch(() => undefined);
        if (errorUpdate.record === lastError) {
            await showFailure(previous === FAILURE_SAVED ? FAILURE_SAVED : FAILURE_UNSAVED);
        }
    }
}

/**
 * Removes the record of an earlier failure after a successful copy, and clears the badge
 * and the tooltip hint.
 * @returns {Promise<void>} Rejects if the record could not be removed. The badge then stays,
 *     like the record that the options page still shows.
 */
async function clearCopyError() {
    if (await getFailure() !== FAILURE_NONE) {
        await writeErrorRecord(null);
    } else {
        await showFailure(FAILURE_NONE); // Retry a badge that failed to clear.
    }
}

/**
 * @param {unknown} error
 * @returns {string} Readable description, including the causes of an AggregateError.
 */
function describeError(error) {
    if (error instanceof AggregateError) {
        return [error.message, ...error.errors.map((inner) => `- ${describeError(inner)}`)].join('\n');
    }
    return typeof error?.message === 'string' ? error.message : String(error);
}

/**
 * @returns {Promise<string>} Browser name and version, as precise as the browser reveals.
 */
async function describeBrowser() {
    try {
        if (typeof browser.runtime.getBrowserInfo === 'function') {
            const info = await browser.runtime.getBrowserInfo();
            return `${info.name} ${info.version} (build ${info.buildID})`;
        }
        const values = await navigator.userAgentData?.getHighEntropyValues(['fullVersionList']);
        const brands = values?.fullVersionList?.filter((brand) => !/not.?a.?brand/i.test(brand.brand));
        if (brands?.length) {
            return brands.map((brand) => `${brand.brand} ${brand.version}`).join(', ');
        }
    } catch {
        // Fall back to the user agent string.
    }
    return navigator.userAgent;
}

/**
 * @returns {Promise<string>} Operating system and architecture.
 */
async function describePlatform() {
    try {
        const { os, arch } = await browser.runtime.getPlatformInfo();
        return `${os} ${arch}`;
    } catch {
        return 'unknown';
    }
}
