// A simulated browser for Tabbard's unit tests.
//
// It runs the real background.js, clipboard.js and options.js, each in a context of its own
// like in a browser, against fake extension APIs. Tests decide when an API call answers, or
// that it fails, and move a fake clock. So the schedules that go wrong in a real browser only
// once in a while happen here every time.

import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const ROOT = new URL('../../', import.meta.url);
const read = (name) => readFileSync(new URL(name, ROOT), 'utf8');
const SOURCES = { background: read('background.js'), clipboard: read('clipboard.js'), options: read('options.js') };
const OPTIONS_HTML = read('options.html');

export const EXTENSION_ID = 'tabbardunittestextension';
export const EXTENSION_URL = `chrome-extension://${EXTENSION_ID}/`;
export const MENU_ITEM_ID = 'c49bb168-99b0-479f-b560-30c6b4cc067a';
export const TITLE_COPY_ALL = 'Copy all tab URLs';
export const TITLE_COPY_SELECTED = 'Copy selected tab URLs';

// Node reports a rejection that nothing handles only after the promise jobs have run.
const unhandledRejections = [];
process.on('unhandledRejection', (reason) => unhandledRejections.push(reason));

/**
 * Lets everything run that can run without the clock or a held call moving on.
 * @returns {Promise<void>}
 */
export async function settle() {
    for (let round = 0; round < 3; round++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}

/**
 * @returns {unknown[]} Reasons of the rejections that no code handled since the last call.
 */
export function takeUnhandledRejections() {
    return unhandledRejections.splice(0);
}

/**
 * Copies a value the way browsers pass messages and menu properties between processes: as
 * JSON, which drops properties that are undefined.
 * @param {unknown} value
 * @returns {unknown}
 */
function toJson(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * @param {string} name
 * @returns {{url: string, title: string}} Properties of a tab with a web page.
 */
export function site(name) {
    return { url: `https://${name}.example/`, title: `Site ${name.toUpperCase()}` };
}

/**
 * @param {FakeBrowser} world
 * @param {object[]} tabs
 * @param {{titles?: boolean}} [options]
 * @returns {string} What Tabbard copies for these tabs.
 */
export function textOf(world, tabs, { titles = true } = {}) {
    const { eol } = world;
    return tabs.map((tab) => (titles ? `${tab.title}${eol}${tab.url}` : tab.url)).join(titles ? eol + eol : eol);
}

class FakeEvent {
    listeners = [];

    addListener(listener) {
        this.listeners.push(listener);
    }

    removeListener(listener) {
        this.listeners = this.listeners.filter((other) => other !== listener);
    }

    fire(...args) {
        for (const listener of [...this.listeners]) {
            listener(...args);
        }
    }
}

class Clock {
    now = 0;
    #timers = new Map();
    #nextId = 1;

    setTimeout = (callback, ms = 0, ...args) => {
        const id = this.#nextId++;
        this.#timers.set(id, { at: this.now + ms, callback, args });
        return id;
    };

    clearTimeout = (id) => {
        this.#timers.delete(id);
    };

    get pending() {
        return this.#timers.size;
    }

    clear() {
        this.#timers.clear();
    }

    /**
     * Moves the time forward and runs the timers that come due, in order.
     * @param {number} ms
     * @returns {Promise<void>}
     */
    async advance(ms) {
        const end = this.now + ms;
        for (;;) {
            await settle();
            const due = [...this.#timers].filter(([, timer]) => timer.at <= end)
                .sort(([idA, a], [idB, b]) => a.at - b.at || idA - idB)[0];
            if (!due) {
                break;
            }
            const [id, timer] = due;
            this.#timers.delete(id);
            this.now = timer.at;
            timer.callback(...timer.args);
        }
        this.now = end;
        await settle();
    }
}

/**
 * @typedef {object} BrowserConfig
 * @property {'chrome' | 'firefox'} [kind] - `chrome`: a service worker with offscreen documents
 *     and `pendingUrl`. `firefox`: an event page with a document, and `browser.*` only.
 * @property {boolean} [browserNamespace] - Whether Chrome has a `browser` namespace of its own.
 * @property {boolean} [callbackMenus] - Chrome 121-122: `contextMenus.update()` and
 *     `removeAll()` return nothing and report only to a callback.
 * @property {boolean} [clipboardApi] - Whether the background context has `navigator.clipboard`.
 * @property {boolean} [offscreen] - Whether Chrome has offscreen documents.
 * @property {boolean} [tabContext] - Whether menu items can be added to tabs.
 * @property {boolean} [contextTypes] - Whether the browser lists its menu contexts, so that
 *     the extension can know about `tabContext` without trying.
 * @property {boolean} [getContexts] - Whether `runtime.getContexts()` exists.
 * @property {boolean} [menuInstalled] - Whether the menu item exists from an earlier install.
 * @property {boolean} [storageEventsAfterReply] - Firefox may deliver `storage.onChanged`
 *     after the call that caused it has answered.
 * @property {string} [os] - `runtime.getPlatformInfo().os`.
 */

export class FakeBrowser {
    clock = new Clock();
    /** @type {{id: number, type: string, tabs: object[]}[]} */
    windows = [];
    storage = {};
    /** `badgeTexts` and `titles` list every value that the extension set, in order. */
    action = { title: TITLE_COPY_ALL, badgeText: '', badgeColor: null, badgeTexts: [], titles: [] };
    /** @type {Map<string, {title: string, contexts: string[]}>} */
    menu = new Map();
    clipboard = { text: null, writes: [] };
    offscreen = { document: null, created: 0, closed: 0 };
    /** Names of the API calls made, in order. Page calls have a `page.` or `options.` prefix. */
    calls = [];
    errors = [];
    warnings = [];
    /** Errors that a callback-style API reported while nobody read `runtime.lastError`. */
    uncheckedLastErrors = [];
    /** Names of the `contextMenus` calls, other than `create`, that passed a callback. */
    menuCallsWithCallback = [];
    pageExecCommandWorks = true;
    lastFocusedWindowId;

    #config;
    #contexts = [];
    #plans = new Map();
    #always = new Map();
    #nextId = 1;
    #lastError = null;
    #lastErrorChecked = false;
    #background = null;

    /**
     * @param {BrowserConfig} [config]
     */
    constructor(config = {}) {
        const firefox = config.kind === 'firefox';
        this.#config = {
            kind: 'chrome',
            browserNamespace: true,
            callbackMenus: false,
            clipboardApi: firefox,
            offscreen: true,
            tabContext: true,
            contextTypes: true,
            getContexts: true,
            menuInstalled: true,
            storageEventsAfterReply: firefox,
            os: 'win',
            ...config
        };
        if (this.#config.menuInstalled) {
            this.menu.set(MENU_ITEM_ID, { title: TITLE_COPY_ALL, contexts: ['tab', 'page'] });
        }
    }

    get isFirefox() {
        return this.#config.kind === 'firefox';
    }

    get eol() {
        return this.#config.os === 'win' ? '\r\n' : '\n';
    }

    // Tabs and windows

    /**
     * @param {{url?: string, title?: string, pendingUrl?: string, highlighted?: boolean}[]} tabs
     * @returns {{id: number, tabs: object[]}} The live window. The first tab is active.
     */
    addWindow(tabs) {
        const win = { id: this.#nextId++, type: 'normal', tabs: [] };
        this.windows.push(win);
        this.lastFocusedWindowId ??= win.id;
        for (const tab of tabs) {
            this.addTab(win.id, tab);
        }
        return win;
    }

    addTab(windowId, properties = {}) {
        const win = this.#window(windowId);
        const active = win.tabs.length === 0;
        const tab = {
            id: this.#nextId++,
            windowId,
            index: win.tabs.length,
            active,
            highlighted: active,
            status: 'complete',
            url: '',
            title: '',
            ...properties
        };
        win.tabs.push(tab);
        this.#background?.events['tabs.onCreated'].fire(structuredClone(tab));
        return tab;
    }

    /**
     * Selects tabs like a user who clicks them with Ctrl, and tells the extension.
     * @param {number} windowId
     * @param {object[]} tabs - Tabs of that window. The first one becomes the active tab.
     */
    highlight(windowId, tabs) {
        const ids = tabs.map((tab) => tab.id);
        for (const tab of this.#window(windowId).tabs) {
            tab.highlighted = ids.includes(tab.id);
            tab.active = tab.id === ids[0];
        }
        this.#background?.events['tabs.onHighlighted'].fire({ windowId, tabIds: ids });
    }

    /**
     * Gives a window the focus and tells the extension.
     * @param {number} windowId
     */
    focus(windowId) {
        this.lastFocusedWindowId = windowId;
        this.#background?.events['windows.onFocusChanged'].fire(windowId);
    }

    get allTabs() {
        return this.windows.flatMap((win) => win.tabs);
    }

    #window(windowId) {
        const win = this.windows.find((other) => other.id === windowId);
        if (!win) {
            throw new Error(`No window with id: ${windowId}.`);
        }
        return win;
    }

    #removeTab(tabId) {
        for (const win of this.windows) {
            const index = win.tabs.findIndex((tab) => tab.id === tabId);
            if (index !== -1) {
                win.tabs.splice(index, 1);
                win.tabs.forEach((tab, position) => {
                    tab.index = position;
                });
                this.#contexts.find((context) => context.tabId === tabId)?.destroy();
                return;
            }
        }
        throw new Error(`No tab with id: ${tabId}.`);
    }

    // Control over API calls

    /**
     * Makes the next call of an API wait for the test. The call takes effect right away and
     * only its answer waits, like a slow browser, unless `before` holds the call itself back.
     * @param {string} name - For example 'windows.getAll'.
     * @param {{before?: boolean}} [options]
     * @returns {{called: Promise<void>, release: () => Promise<void>, reject: (error: Error) => Promise<void>}}
     *     `release()` lets the call answer. `reject()` makes it fail instead.
     */
    hold(name, { before = false } = {}) {
        let open;
        let fail;
        let markCalled;
        const gate = new Promise((resolve, reject) => {
            open = resolve;
            fail = reject;
        });
        gate.catch(() => {});
        const called = new Promise((resolve) => {
            markCalled = resolve;
        });
        this.#plan(name, { gate, before, markCalled });
        return {
            called,
            release: async () => {
                open();
                await settle();
            },
            reject: async (error) => {
                fail(error);
                await settle();
            }
        };
    }

    /**
     * Makes the next calls of an API fail without any effect.
     * @param {string} name
     * @param {string} message
     * @param {number} [times] - `Infinity` for every call from now on.
     */
    fail(name, message, times = 1) {
        if (times === Infinity) {
            this.#always.set(name, message);
            return;
        }
        for (let i = 0; i < times; i++) {
            this.#plan(name, { error: new Error(message) });
        }
    }

    /**
     * Leaves the next calls of an API alone, so that a fail() or hold() after it applies to
     * a later call.
     * @param {string} name
     * @param {number} [times]
     */
    pass(name, times = 1) {
        for (let i = 0; i < times; i++) {
            this.#plan(name, { pass: true });
        }
    }

    /** Lets an API that fail() broke for good work again. */
    repair(name) {
        this.#always.delete(name);
    }

    /**
     * @param {string} name
     * @returns {number} How often the API was called.
     */
    count(name) {
        return this.calls.filter((call) => call === name).length;
    }

    #plan(name, plan) {
        if (!this.#plans.has(name)) {
            this.#plans.set(name, []);
        }
        this.#plans.get(name).push(plan);
    }

    /**
     * Runs one API call for a context, the way hold() and fail() planned it.
     * @param {object} context - The calling context. A stopped one never gets an answer.
     * @param {string} name
     * @param {() => unknown} effect - What the call does. May be asynchronous.
     * @returns {Promise<unknown>}
     */
    #call(context, name, effect) {
        if (!context.alive) {
            return new Promise(() => {});
        }
        this.calls.push(name);
        const run = () => new Promise((resolve) => {
            resolve(effect());
        });
        if (this.#always.has(name)) {
            return Promise.reject(new Error(this.#always.get(name)));
        }
        const plan = this.#plans.get(name)?.shift();
        if (!plan || plan.pass) {
            return run();
        }
        if (plan.error) {
            return Promise.reject(plan.error);
        }
        plan.markCalled();
        if (plan.before) {
            return plan.gate.then(run);
        }
        const outcome = run();
        outcome.catch(() => {});
        return plan.gate.then(() => outcome);
    }

    // Contexts

    /**
     * Starts the background script, as an event does that finds it stopped.
     * @returns {this}
     */
    startBackground() {
        this.stopBackground();
        const context = this.#createContext({ name: 'background', url: `${EXTENSION_URL}background.js` });
        context.events = Object.fromEntries([
            'action.onClicked', 'contextMenus.onClicked', 'runtime.onInstalled', 'runtime.onStartup',
            'tabs.onCreated', 'tabs.onHighlighted', 'windows.onFocusChanged'
        ].map((name) => [name, new FakeEvent()]));
        this.#background = context;

        const api = this.#backgroundApi(context);
        const globals = {
            chrome: api,
            navigator: this.#backgroundNavigator(context),
            crypto: globalThis.crypto,
            AbortController,
            setTimeout: this.clock.setTimeout,
            clearTimeout: this.clock.clearTimeout,
            console: this.#console()
        };
        if (this.isFirefox || this.#config.browserNamespace) {
            globals.browser = api;
        }
        if (this.isFirefox) {
            globals.document = this.#backgroundDocument();
        }
        context.vm = vm.createContext(globals);
        vm.runInContext(SOURCES.background, context.vm, { filename: 'background.js' });
        return this;
    }

    /** Stops the background script, as the browser does after some idle time. */
    stopBackground() {
        this.#background?.destroy();
        this.#background = null;
        this.clock.clear();
    }

    /**
     * Reads a top-level variable of background.js.
     * @param {string} expression
     * @returns {unknown}
     */
    inspect(expression) {
        return vm.runInContext(expression, this.#background.vm);
    }

    install() {
        this.#background.events['runtime.onInstalled'].fire({ reason: 'install' });
    }

    startup() {
        this.#background.events['runtime.onStartup'].fire();
    }

    /**
     * Clicks the toolbar button in a tab.
     * @param {object} tab
     */
    clickAction(tab) {
        this.#background.events['action.onClicked'].fire(structuredClone(tab));
    }

    /**
     * Chooses Tabbard's item from a context menu.
     * @param {object} [tab] - The browser doesn't always name the tab.
     */
    clickMenu(tab) {
        this.#background.events['contextMenus.onClicked'].fire({ menuItemId: MENU_ITEM_ID }, tab && structuredClone(tab));
    }

    /**
     * Opens Tabbard's options page in a new tab of a window.
     * @param {number} windowId
     * @param {{script?: boolean}} [options] - Without the script, the page only sends messages.
     * @returns {OptionsPage}
     */
    openOptionsPage(windowId, { script = true } = {}) {
        const url = `${EXTENSION_URL}options.html`;
        const tab = this.addTab(windowId, { url, title: 'Tabbard Options', active: false, highlighted: false });
        const context = this.#createContext({ name: 'options', url, tabId: tab.id });
        const page = new OptionsPage(this, context, tab);
        if (script) {
            const api = this.#pageApi(context, 'options');
            context.vm = vm.createContext({ chrome: api, document: page.document, URL, console: this.#console() });
            vm.runInContext(SOURCES.options, context.vm, { filename: 'options.js' });
        }
        return page;
    }

    #createContext(properties) {
        const context = {
            alive: true,
            onMessage: new FakeEvent(),
            onStorageChanged: new FakeEvent(),
            channels: new Set(),
            ...properties,
            destroy: () => {
                context.alive = false;
                context.onMessage.listeners = [];
                context.onStorageChanged.listeners = [];
                for (const close of context.channels) {
                    close();
                }
                this.#contexts = this.#contexts.filter((other) => other !== context);
            }
        };
        this.#contexts.push(context);
        return context;
    }

    #console() {
        return {
            log: () => {},
            warn: (...args) => this.warnings.push(args),
            error: (...args) => this.errors.push(args)
        };
    }

    /** Loads clipboard.html, as an offscreen document or in the tab of a helper. */
    #openClipboardPage(search, tabId) {
        const context = this.#createContext({ name: 'clipboard', url: `${EXTENSION_URL}clipboard.html${search}`, tabId });
        const textarea = {
            value: '',
            select() {}
        };
        const api = this.#pageApi(context, 'page');
        context.vm = vm.createContext({
            chrome: api,
            location: { search },
            URLSearchParams,
            console: this.#console(),
            document: {
                querySelector: (selector) => (selector === '#text' ? textarea : null),
                execCommand: (command) => {
                    if (command !== 'copy' || !this.pageExecCommandWorks) {
                        return false;
                    }
                    this.#writeClipboard(textarea.value, 'page exec-command');
                    return true;
                }
            },
            navigator: {
                clipboard: {
                    writeText: (text) => this.#call(context, 'page.clipboard.writeText',
                        () => this.#writeClipboard(text, 'page clipboard-api'))
                }
            }
        });
        vm.runInContext(SOURCES.clipboard, context.vm, { filename: 'clipboard.js' });
        return context;
    }

    #writeClipboard(text, via) {
        this.clipboard.text = text;
        this.clipboard.writes.push({ text, via });
    }

    // Messages between contexts

    async #sendMessage(from, message) {
        await null; // A message arrives later, never during the call that sends it.
        const receivers = this.#contexts.filter((context) => context !== from && context.onMessage.listeners.length > 0);
        if (receivers.length === 0) {
            throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        const sender = { id: EXTENSION_ID, url: from.url };
        if (from.tabId !== undefined) {
            sender.tab = structuredClone(this.allTabs.find((tab) => tab.id === from.tabId));
        }
        return new Promise((resolve, reject) => {
            let settled = false;
            let waiting = 0;
            const closed = () => {
                waiting -= 1;
                if (!settled && waiting === 0) {
                    settled = true;
                    reject(new Error('A listener indicated an asynchronous response by returning true, '
                        + 'but the message channel closed before a response was received'));
                }
            };
            for (const receiver of receivers) {
                for (const listener of [...receiver.onMessage.listeners]) {
                    const respond = (response) => {
                        receiver.channels.delete(closed);
                        if (!settled) {
                            settled = true;
                            resolve(toJson(response));
                        }
                    };
                    if (listener(toJson(message), structuredClone(sender), respond) === true && !settled) {
                        waiting += 1;
                        receiver.channels.add(closed);
                    }
                }
            }
            if (!settled && waiting === 0) {
                settled = true;
                resolve(undefined);
            }
        });
    }

    // Storage

    #storageGet(keys) {
        if (keys === null || keys === undefined) {
            return structuredClone(this.storage);
        }
        const defaults = typeof keys === 'string' ? { [keys]: undefined }
            : Array.isArray(keys) ? Object.fromEntries(keys.map((key) => [key, undefined])) : keys;
        const result = {};
        for (const [key, fallback] of Object.entries(defaults)) {
            const value = key in this.storage ? this.storage[key] : fallback;
            if (value !== undefined) {
                result[key] = structuredClone(value);
            }
        }
        return result;
    }

    #storageChange(apply) {
        const before = structuredClone(this.storage);
        apply();
        const changes = {};
        for (const key of new Set([...Object.keys(before), ...Object.keys(this.storage)])) {
            if (JSON.stringify(before[key]) !== JSON.stringify(this.storage[key])) {
                changes[key] = {};
                if (key in before) {
                    changes[key].oldValue = before[key];
                }
                if (key in this.storage) {
                    changes[key].newValue = structuredClone(this.storage[key]);
                }
            }
        }
        if (Object.keys(changes).length === 0) {
            return;
        }
        const notify = () => {
            for (const context of [...this.#contexts]) {
                context.onStorageChanged.fire(structuredClone(changes), 'local');
            }
        };
        if (this.#config.storageEventsAfterReply) {
            setImmediate(notify);
        } else {
            notify();
        }
    }

    #storageApi(context, prefix) {
        const name = (method) => `${prefix}storage.local.${method}`;
        return {
            local: {
                get: (keys) => this.#call(context, name('get'), () => this.#storageGet(keys)),
                set: (items) => this.#call(context, name('set'), () => {
                    this.#storageChange(() => Object.assign(this.storage, structuredClone(items)));
                }),
                remove: (keys) => this.#call(context, name('remove'), () => {
                    this.#storageChange(() => {
                        for (const key of [keys].flat()) {
                            delete this.storage[key];
                        }
                    });
                })
            },
            onChanged: context.onStorageChanged
        };
    }

    // APIs of the pages

    #pageApi(context, prefix) {
        return {
            runtime: {
                id: EXTENSION_ID,
                getURL: (path) => EXTENSION_URL + path,
                onMessage: context.onMessage,
                sendMessage: (message) => this.#call(context, `${prefix}.runtime.sendMessage`,
                    () => this.#sendMessage(context, message))
            },
            storage: this.#storageApi(context, `${prefix}.`)
        };
    }

    // APIs of the background script

    #backgroundNavigator(context) {
        const navigator = { userAgent: 'FakeBrowser/1.0' };
        if (!this.isFirefox) {
            navigator.userAgentData = {
                getHighEntropyValues: () => this.#call(context, 'userAgentData.getHighEntropyValues', () => ({
                    fullVersionList: [{ brand: 'Not;A=Brand', version: '99.0.0.0' }, { brand: 'Chromium', version: '162.0.8229.0' }]
                }))
            };
        }
        if (this.#config.clipboardApi) {
            navigator.clipboard = {
                writeText: (text) => this.#call(context, 'clipboard.writeText',
                    () => this.#writeClipboard(text, 'background clipboard-api'))
            };
        }
        return navigator;
    }

    #backgroundDocument() {
        let selected = '';
        return {
            body: { append() {} },
            createElement: () => ({
                value: '',
                select() {
                    selected = this.value;
                },
                remove() {}
            }),
            execCommand: (command) => {
                this.calls.push('document.execCommand');
                if (command !== 'copy' || this.#always.has('document.execCommand')) {
                    return false;
                }
                this.#writeClipboard(selected, 'background exec-command');
                return true;
            }
        };
    }

    /**
     * Finishes a `contextMenus` call. A callback style API returns nothing and reports to
     * the callback, where the error is in `runtime.lastError` only while the callback runs.
     */
    #menuCall(context, name, effect, callback, callbackOnly) {
        if (callback !== undefined && name !== 'contextMenus.create') {
            this.menuCallsWithCallback.push(name);
        }
        const outcome = this.#call(context, name, effect);
        if (!callbackOnly && callback === undefined) {
            return outcome;
        }
        const report = (error) => {
            this.#lastError = error ? { message: error.message } : null;
            this.#lastErrorChecked = false;
            try {
                callback?.();
            } finally {
                if (error && !this.#lastErrorChecked) {
                    this.uncheckedLastErrors.push(error.message);
                }
                this.#lastError = null;
            }
        };
        outcome.then(() => report(null), report);
        return undefined;
    }

    #backgroundApi(context) {
        const world = this;
        const config = this.#config;
        const call = (name, effect) => this.#call(context, name, effect);
        const events = context.events;
        const queryTabs = ({ windowId, lastFocusedWindow, highlighted, active }) => this.windows
            .filter((win) => (windowId === undefined || win.id === windowId)
                && (!lastFocusedWindow || win.id === this.lastFocusedWindowId))
            .flatMap((win) => win.tabs)
            .filter((tab) => (highlighted === undefined || tab.highlighted === highlighted)
                && (active === undefined || tab.active === active));
        const describeWindow = (win, populate) => structuredClone({
            id: win.id,
            type: win.type,
            focused: win.id === this.lastFocusedWindowId,
            ...(populate ? { tabs: win.tabs } : {})
        });

        const api = {
            runtime: {
                id: EXTENSION_ID,
                get lastError() {
                    world.#lastErrorChecked = true;
                    return world.#lastError ?? undefined;
                },
                getURL: (path) => EXTENSION_URL + path,
                getManifest: () => ({ version: '0.0.0-test' }),
                getPlatformInfo: () => call('runtime.getPlatformInfo', () => ({ os: config.os, arch: 'x86-64' })),
                onMessage: context.onMessage,
                onInstalled: events['runtime.onInstalled'],
                onStartup: events['runtime.onStartup'],
                sendMessage: (message) => call('runtime.sendMessage', () => this.#sendMessage(context, message))
            },
            storage: this.#storageApi(context, ''),
            action: {
                onClicked: events['action.onClicked'],
                setTitle: ({ title }) => call('action.setTitle', () => {
                    this.action.title = title;
                    this.action.titles.push(title);
                }),
                setBadgeText: ({ text }) => call('action.setBadgeText', () => {
                    this.action.badgeText = text;
                    this.action.badgeTexts.push(text);
                }),
                setBadgeBackgroundColor: ({ color }) => call('action.setBadgeBackgroundColor', () => {
                    this.action.badgeColor = color;
                }),
                getBadgeText: () => call('action.getBadgeText', () => this.action.badgeText)
            },
            tabs: {
                onCreated: events['tabs.onCreated'],
                onHighlighted: events['tabs.onHighlighted'],
                query: (queryInfo) => call('tabs.query', () => structuredClone(queryTabs(queryInfo))),
                create: ({ url, windowId = this.lastFocusedWindowId }) => call('tabs.create', () => {
                    const helper = url.startsWith(`${EXTENSION_URL}clipboard.html`);
                    // Chrome provides pendingUrl. Firefox's TabOpen event exposes the
                    // destination as the initial label while the URL is still about:blank.
                    const tab = this.addTab(windowId, this.isFirefox
                        ? { url: 'about:blank', title: url.replace(/^[^:]+:\/\//, ''), active: false, highlighted: false }
                        : { url: '', pendingUrl: url, status: 'loading', active: false, highlighted: false });
                    tab.status = 'loading';
                    this.#call(context, 'page.load', () => {}).then(() => {
                        if (!this.allTabs.includes(tab)) {
                            return; // Closed before it could load.
                        }
                        Object.assign(tab, { url, status: 'complete', title: helper ? 'Copying tab URLs… – Tabbard' : url });
                        delete tab.pendingUrl;
                        if (helper) {
                            this.#openClipboardPage(new URL(url).search, tab.id);
                        }
                    });
                    return structuredClone(tab);
                }),
                remove: (tabId) => call('tabs.remove', () => this.#removeTab(tabId))
            },
            windows: {
                WINDOW_ID_NONE: -1,
                onFocusChanged: events['windows.onFocusChanged'],
                get: (windowId, { populate } = {}) => call('windows.get', () => describeWindow(this.#window(windowId), populate)),
                getLastFocused: ({ populate } = {}) => call('windows.getLastFocused',
                    () => describeWindow(this.#window(this.lastFocusedWindowId), populate)),
                getAll: ({ populate } = {}) => call('windows.getAll', () => this.windows.map((win) => describeWindow(win, populate)))
            },
            contextMenus: {
                onClicked: events['contextMenus.onClicked'],
                create: (properties, callback) => {
                    if (!config.tabContext && properties.contexts?.includes('tab')) {
                        throw new TypeError("Error at property 'contexts': Value must be one of all, page, selection.");
                    }
                    this.#menuCall(context, 'contextMenus.create', () => {
                        if (this.menu.has(properties.id)) {
                            throw new Error(`Cannot create item with duplicate id ${properties.id}`);
                        }
                        this.menu.set(properties.id, toJson({ title: properties.title, contexts: properties.contexts }));
                    }, callback ?? (() => {}), true);
                    return properties.id;
                },
                update: (id, properties, callback) => this.#menuCall(context, 'contextMenus.update', () => {
                    if (!this.menu.has(id)) {
                        throw new Error(`Cannot find menu item with id ${id}`);
                    }
                    Object.assign(this.menu.get(id), toJson(properties));
                }, callback, config.callbackMenus),
                removeAll: (callback) => this.#menuCall(context, 'contextMenus.removeAll', () => {
                    this.menu.clear();
                }, callback, config.callbackMenus)
            }
        };
        if (config.contextTypes) {
            api.contextMenus.ContextType = config.tabContext
                ? { ALL: 'all', PAGE: 'page', TAB: 'tab' }
                : { ALL: 'all', PAGE: 'page' };
        }

        if (this.isFirefox) {
            api.runtime.getBrowserInfo = () => call('runtime.getBrowserInfo',
                () => ({ name: 'Firefox', version: '162.0', buildID: '20261201000000' }));
        }
        if (this.isFirefox || !config.offscreen) {
            return api;
        }

        api.runtime.ContextType = { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' };
        if (config.getContexts) {
            api.runtime.getContexts = () => call('runtime.getContexts', () => (this.offscreen.document
                ? [{ contextType: 'OFFSCREEN_DOCUMENT', documentUrl: this.offscreen.document.url }]
                : []));
        }
        api.offscreen = {
            Reason: { CLIPBOARD: 'CLIPBOARD' },
            createDocument: ({ url }) => call('offscreen.createDocument', () => {
                if (this.offscreen.document) {
                    throw new Error('Only a single offscreen document may be created.');
                }
                this.offscreen.document = this.#openClipboardPage(new URL(url, EXTENSION_URL).search);
                this.offscreen.created += 1;
            }),
            closeDocument: () => call('offscreen.closeDocument', () => {
                if (!this.offscreen.document) {
                    throw new Error('No current offscreen document.');
                }
                this.offscreen.document.destroy();
                this.offscreen.document = null;
                this.offscreen.closed += 1;
            })
        };
        return api;
    }

    /**
     * Leaves an offscreen document behind, as a service worker does that is stopped before
     * it can close its document.
     */
    leaveOffscreenDocument() {
        this.offscreen.document = this.#openClipboardPage('');
    }

    /**
     * @param {object} context - Context of a page.
     * @param {object} message
     * @returns {Promise<unknown>} The reply.
     */
    sendFrom(context, message) {
        return this.#sendMessage(context, message);
    }
}

/**
 * Tabbard's options page with a document that has the elements of options.html.
 */
class OptionsPage {
    #world;
    #context;
    #elements = new Map();

    constructor(world, context, tab) {
        this.#world = world;
        this.#context = context;
        this.tab = tab;
        for (const [tag, id] of OPTIONS_HTML.matchAll(/<\w+[^>]*\bid="([^"]+)"[^>]*>/g)) {
            const listeners = {};
            this.#elements.set(id, {
                id,
                checked: false,
                disabled: /\bdisabled\b/.test(tag),
                hidden: /\bhidden\b/.test(tag),
                textContent: '',
                href: '',
                addEventListener: (type, listener) => (listeners[type] ??= []).push(listener),
                dispatch: (type) => listeners[type]?.forEach((listener) => listener())
            });
        }
        this.document = { querySelector: (selector) => this.#elements.get(selector.replace(/^#/, '')) ?? null };
    }

    /**
     * @param {string} id
     * @returns {object} The element with this ID in options.html.
     */
    element(id) {
        const element = this.#elements.get(id);
        if (!element) {
            throw new Error(`options.html has no element with the ID "${id}".`);
        }
        return element;
    }

    /** Clicks a checkbox like a user, who can't change a disabled one. */
    toggle(id) {
        const checkbox = this.element(id);
        if (checkbox.disabled) {
            throw new Error(`The checkbox "${id}" is disabled.`);
        }
        checkbox.checked = !checkbox.checked;
        checkbox.dispatch('change');
    }

    click(id) {
        this.element(id).dispatch('click');
    }

    /**
     * Sends a message to the background script.
     * @param {object} message
     * @returns {Promise<unknown>} The reply.
     */
    send(message) {
        return this.#world.sendFrom(this.#context, { target: 'background', ...message });
    }

    /** Copies as if the user clicked in this page's window. */
    copy(strategy) {
        return this.send({ type: 'copy-tabs', strategy });
    }
}
