// Regression tests for background.js. Each group replays, against the simulated browser in
// fake-browser.mjs, a schedule under which the extension used to misbehave.

import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import {
    EXTENSION_URL, FakeBrowser, MENU_ITEM_ID, TITLE_COPY_ALL, TITLE_COPY_SELECTED, settle, site, takeUnhandledRejections, textOf
} from './fake-browser.mjs';

const HINT_SAVED = '\nThe last copy failed. Open the Tabbard options for details.';
const HINT_UNSAVED = '\nThe last copy failed, and its details could not be saved. Click to try again.';
const EARLIER_FAILURE = {
    time: '2026-12-01T10:00:00.000Z',
    message: 'An earlier failure.',
    extensionVersion: '0.0.0-test',
    browser: 'FakeBrowser',
    os: 'win x86-64',
    environment: 'service worker'
};

/**
 * A browser with three tabs in one window and two in another, running background.js.
 * @param {object} [config] - See BrowserConfig in fake-browser.mjs.
 * @param {(world: FakeBrowser) => void} [prepare] - Runs before background.js starts.
 */
function createWorld(config, prepare) {
    const world = new FakeBrowser(config);
    const main = world.addWindow([site('a'), site('b'), site('c')]);
    const other = world.addWindow([site('d'), site('e')]);
    prepare?.(world);
    world.startBackground();
    return { world, main, other };
}

/**
 * @returns {object} Everything that a user can tell about the last copy.
 */
function outcome(world) {
    return {
        clipboard: world.clipboard.text,
        failure: world.storage.lastError?.message ?? null,
        badge: world.action.badgeText,
        title: world.action.title
    };
}

const texts = (world) => world.clipboard.writes.map((write) => write.text);
const isHelperTab = (tab) => [tab.url, tab.pendingUrl].some((url) => url?.startsWith(`${EXTENSION_URL}clipboard.html`));

/** Makes the next copy fail in a Chrome without the Clipboard API: no document, no tab. */
function breakClipboard(world) {
    world.fail('offscreen.createDocument', 'Offscreen documents are broken.');
    world.fail('tabs.create', 'Tabs are broken.');
}

afterEach(async () => {
    await settle();
    assert.deepEqual(takeUnhandledRejections(), [], 'A promise was rejected and nothing handled it.');
});

describe('Copies finish in the order of the clicks (finding 1)', () => {
    test('a copy whose tabs arrive late is still written before the copy clicked after it', async () => {
        const { world, main } = createWorld();
        const everything = textOf(world, world.allTabs);
        const selection = [main.tabs[0], main.tabs[2]];
        const listing = world.hold('windows.getAll');

        world.clickAction(main.tabs[0]);
        await listing.called;
        world.highlight(main.id, selection);
        world.clickAction(main.tabs[0]);
        await settle();
        assert.deepEqual(texts(world), [], 'The second copy has to wait for the first one.');

        await listing.release();
        assert.deepEqual(texts(world), [everything, textOf(world, selection)]);
        assert.deepEqual(outcome(world), {
            clipboard: textOf(world, selection),
            failure: null,
            badge: '',
            title: TITLE_COPY_SELECTED
        });
    });

    test('a failure whose details arrive late is recorded before the next copy succeeds', async () => {
        const { world, main } = createWorld();
        breakClipboard(world);
        const diagnostics = world.hold('userAgentData.getHighEntropyValues');

        world.clickAction(main.tabs[0]);
        await diagnostics.called;
        world.clickAction(main.tabs[0]);
        await settle();
        assert.deepEqual(texts(world), [], 'The second copy has to wait for the first one.');

        await diagnostics.release();
        assert.deepEqual(world.action.badgeTexts, ['!', ''], 'The failure showed first, then the success cleared it.');
        assert.ok(world.calls.indexOf('storage.local.set') < world.calls.indexOf('storage.local.remove'));
        assert.deepEqual(outcome(world), {
            clipboard: textOf(world, world.allTabs),
            failure: null,
            badge: '',
            title: TITLE_COPY_ALL
        });
    });

    test('browser details that never arrive hold up the next copy only briefly', async () => {
        const { world, main } = createWorld();
        breakClipboard(world);
        world.hold('userAgentData.getHighEntropyValues');

        world.clickAction(main.tabs[0]);
        await world.clock.advance(2_000);

        assert.equal(world.storage.lastError.browser, 'FakeBrowser/1.0');
        assert.equal(world.action.badgeText, '!');
    });

    test('a stalled save cannot block the next copy or bring back its error afterwards', async () => {
        const { world, main } = createWorld();
        const saving = world.hold('storage.local.set', { before: true });
        breakClipboard(world);
        world.clickAction(main.tabs[0]);
        await saving.called;
        world.clickAction(main.tabs[0]);
        await world.clock.advance(2_000);

        assert.equal(world.clipboard.text, textOf(world, world.allTabs));
        await saving.release();
        assert.equal(world.storage.lastError, undefined);
        assert.deepEqual(world.action.badgeTexts, ['!', '']);
        assert.equal(world.action.title, TITLE_COPY_ALL);
    });

    for (const newer of [false, true]) {
        test(`a late save reply cannot undo dismissal of ${newer ? 'a newer' : 'its own'} failure`, async () => {
            const { world, main } = createWorld();
            const page = world.openOptionsPage(main.id);
            const saving = world.hold('storage.local.set');
            world.fail('windows.getAll', 'First failure.');
            world.clickAction(main.tabs[0]);
            await world.clock.advance(2_000);
            if (newer) {
                world.fail('windows.getAll', 'Second failure.');
                world.clickAction(main.tabs[0]);
                await settle();
            }
            assert.equal(world.storage.lastError.message, newer ? 'Second failure.' : 'First failure.');

            page.click('problem-dismiss');
            await settle();
            await saving.release();
            assert.equal(world.storage.lastError, undefined);
            assert.equal(world.action.badgeText, '');
            assert.equal(page.element('problem').hidden, true);
        });
    }

    test('an unsaved failure does not prevent dismissing the next record before its save replies', async () => {
        const { world, main } = createWorld();
        const page = world.openOptionsPage(main.id);
        world.fail('storage.local.set', 'The disk is full.');
        world.fail('windows.getAll', 'First failure.');
        world.clickAction(main.tabs[0]);
        await settle();
        assert.equal(world.action.title, TITLE_COPY_ALL + HINT_UNSAVED);

        const saving = world.hold('storage.local.set');
        world.fail('windows.getAll', 'Second failure.');
        world.clickAction(main.tabs[0]);
        await saving.called;
        await world.clock.advance(2_000);
        assert.equal(page.element('problem').hidden, false);
        assert.equal(world.storage.lastError.message, 'Second failure.');
        assert.equal(world.action.title, TITLE_COPY_ALL + HINT_SAVED);

        page.click('problem-dismiss');
        await settle();
        assert.equal(world.action.badgeText, '');
        await saving.release();

        assert.equal(world.storage.lastError, undefined);
        assert.equal(page.element('problem').hidden, true);
        assert.equal(world.action.badgeText, '');
        assert.equal(world.action.title, TITLE_COPY_ALL);
    });

    for (const [delay, holdWrite, holdRemoval] of [
        ['reply', false, false],
        ['write before removal', true, true],
        ['write after removal', true, false]
    ]) {
        test(`a late save ${delay} cannot undo a dismissal in progress`, async () => {
            const { world, main } = createWorld();
            const page = world.openOptionsPage(main.id);
            const saving = world.hold('storage.local.set', { before: holdWrite });
            world.fail('windows.getAll', 'First failure.');
            world.clickAction(main.tabs[0]);
            await world.clock.advance(2_000);
            world.fail('windows.getAll', 'Second failure.');
            world.clickAction(main.tabs[0]);
            await settle();
            assert.equal(world.storage.lastError.message, 'Second failure.');

            const removing = world.hold('storage.local.remove', { before: holdRemoval });
            page.click('problem-dismiss');
            await removing.called;
            await saving.release();
            await removing.release();

            assert.equal(world.storage.lastError, undefined);
            assert.equal(page.element('problem').hidden, true);
            assert.equal(world.action.badgeText, '');
            assert.equal(world.action.title, TITLE_COPY_ALL);
        });
    }

    test('a delayed dismissal notification cannot cancel the next save', async () => {
        const { world, main } = createWorld({ storageEventsAfterReply: true });
        const page = world.openOptionsPage(main.id);
        world.fail('windows.getAll', 'First failure.');
        world.clickAction(main.tabs[0]);
        await settle();

        const saving = world.hold('storage.local.set', { before: true });
        page.click('problem-dismiss');
        world.fail('windows.getAll', 'Second failure.');
        world.clickAction(main.tabs[0]);
        await saving.called;
        await settle();
        await saving.release();

        assert.equal(world.storage.lastError.message, 'Second failure.');
        assert.equal(page.element('problem').hidden, false);
        assert.equal(world.action.title, TITLE_COPY_ALL + HINT_SAVED);
    });

    test('a late dismissal request only applies to the report the user saw', async () => {
        const { world, main } = createWorld();
        const page = world.openOptionsPage(main.id);
        world.fail('windows.getAll', 'First failure.');
        await page.copy();
        const dismiss = world.hold('options.runtime.sendMessage', { before: true });
        page.click('problem-dismiss');
        await dismiss.called;
        world.fail('windows.getAll', 'Second failure.');
        await page.copy();
        await dismiss.release();

        assert.equal(world.storage.lastError.message, 'Second failure.');
        assert.match(page.element('problem-details').textContent, /Second failure/);
        assert.match(page.element('status').textContent, /copy error has changed/);
        assert.equal(world.action.badgeText, '!');
    });

    test('a late write before the dismissal notification cannot restore the dismissed report', async () => {
        const { world, main } = createWorld({ storageEventsAfterReply: true });
        const page = world.openOptionsPage(main.id);
        const first = world.hold('storage.local.set', { before: true });
        world.fail('windows.getAll', 'First failure.');
        world.clickAction(main.tabs[0]);
        await world.clock.advance(2_000);
        world.fail('windows.getAll', 'Second failure.');
        await page.copy();
        await settle();
        assert.match(page.element('problem-details').textContent, /Second failure/);

        const removing = world.hold('storage.local.remove');
        page.click('problem-dismiss');
        await removing.called;
        assert.equal(world.storage.lastError, undefined);
        assert.equal(page.element('problem').hidden, false, 'The removal notification has not arrived yet.');
        await first.release();
        await removing.release();

        assert.equal(world.storage.lastError, undefined);
        assert.equal(page.element('problem').hidden, true);
        assert.equal(world.action.badgeText, '');
        assert.equal(world.action.title, TITLE_COPY_ALL);
    });

    test('the first of two stalled removals cannot acknowledge the second one', async () => {
        const { world, main } = createWorld({}, (browser) => {
            browser.storage.lastError = EARLIER_FAILURE;
        });
        const first = world.hold('storage.local.remove', { before: true });
        const second = world.hold('storage.local.remove', { before: true });
        world.clickAction(main.tabs[0]);
        world.clickAction(main.tabs[0]);
        await world.clock.advance(4_000);
        await second.called;
        await first.release();

        world.fail('windows.getAll', 'New failure.');
        world.clickAction(main.tabs[0]);
        await settle();
        const report = world.storage.lastError;
        assert.equal(report.message, 'New failure.');
        await second.release();

        assert.deepEqual(world.storage.lastError, report);
        assert.equal(world.action.badgeText, '!');
        assert.equal(world.action.title, TITLE_COPY_ALL + HINT_SAVED);
    });

    test('Dismiss can retry a removal that timed out without clearing the report', async () => {
        const { world, main } = createWorld({}, (browser) => {
            browser.storage.lastError = EARLIER_FAILURE;
        });
        const page = world.openOptionsPage(main.id);
        world.hold('storage.local.remove', { before: true });
        world.clickAction(main.tabs[0]);
        await world.clock.advance(2_000);
        assert.equal(page.element('problem').hidden, false);

        page.click('problem-dismiss');
        await settle();
        assert.equal(world.storage.lastError, undefined);
        assert.equal(page.element('problem').hidden, true);
        assert.equal(world.action.badgeText, '');
    });

    test('a stalled removal cannot erase the failure of the next copy', async () => {
        const { world, main } = createWorld({}, (browser) => {
            browser.storage.lastError = EARLIER_FAILURE;
        });
        const removal = world.hold('storage.local.remove', { before: true });
        world.clickAction(main.tabs[0]);
        await removal.called;
        breakClipboard(world);
        world.clickAction(main.tabs[0]);
        await world.clock.advance(2_000);

        assert.match(world.storage.lastError.message, /^Every clipboard method failed/);
        await removal.release();
        assert.match(world.storage.lastError.message, /^Every clipboard method failed/);
        assert.equal(world.action.badgeText, '!');
        assert.equal(world.action.title, TITLE_COPY_ALL + HINT_SAVED);
    });

    test('a stalled failure lookup after a storage error cannot block the next copy', async () => {
        const { world, main } = createWorld();
        world.fail('storage.local.get', 'Could not read the settings.');
        world.fail('storage.local.set', 'Could not save the failure.');
        const lookup = world.hold('storage.local.get');
        world.clickAction(main.tabs[0]);
        await lookup.called;
        world.clickAction(main.tabs[0]);
        await world.clock.advance(2_000);

        assert.equal(world.clipboard.text, textOf(world, world.allTabs));
        await lookup.release();
        assert.equal(world.action.badgeText, '');
    });

    for (const call of ['tabs.query', 'action.setBadgeText', 'action.setTitle']) {
        test(`a stalled ${call} while showing a failure cannot undo or block the next success`, async () => {
            const { world, main } = createWorld({ storageEventsAfterReply: true });
            world.pass('tabs.query'); // The highlighted tabs for the first copy.
            const refresh = world.hold(call, { before: true });
            breakClipboard(world);
            world.clickAction(main.tabs[0]);
            await refresh.called;
            world.clickAction(main.tabs[0]);
            await world.clock.advance(2_000);

            assert.equal(world.clipboard.text, textOf(world, world.allTabs));
            await refresh.release();
            assert.equal(world.action.badgeText, '');
            assert.equal(world.action.title, TITLE_COPY_ALL);
        });
    }

    test('a copy that fails to read the tabs waits for its turn, and the next copy still runs', async () => {
        const { world, main } = createWorld();
        const selection = [main.tabs[1], main.tabs[2]];
        const reply = world.hold('runtime.sendMessage');

        world.clickAction(main.tabs[0]);
        await reply.called;
        world.fail('windows.getAll', 'The browser is busy.');
        world.clickAction(main.tabs[0]);
        await settle();
        world.highlight(main.id, selection);
        world.clickAction(main.tabs[0]);
        await settle();
        assert.deepEqual(takeUnhandledRejections(), [], 'The failed read was left unhandled while it waited.');
        assert.equal(world.action.badgeText, '', 'The failure must not show before the first copy has finished.');

        await reply.release();
        assert.deepEqual(world.action.badgeTexts, ['!', '']);
        assert.deepEqual(outcome(world), {
            clipboard: textOf(world, selection),
            failure: null,
            badge: '',
            title: TITLE_COPY_SELECTED
        });
    });

    test('a browser that never lists its tabs fails that copy, not the ones after it', async () => {
        const { world, main } = createWorld();
        const selection = [main.tabs[0], main.tabs[1]];
        world.hold('windows.getAll');

        world.clickAction(main.tabs[0]);
        await settle();
        world.highlight(main.id, selection);
        world.clickAction(main.tabs[0]);
        await world.clock.advance(10_000);

        assert.deepEqual(world.action.badgeTexts, ['!', '']);
        assert.equal(world.clipboard.text, textOf(world, selection));
        assert.equal(world.storage.lastError, undefined);
    });

    test('a copy with a forced clipboard method records neither failure nor success', async () => {
        const { world, main } = createWorld({}, (browser) => {
            browser.storage.lastError = EARLIER_FAILURE;
        });
        const page = world.openOptionsPage(main.id, { script: false });

        const failed = await page.copy('no-such-method');
        assert.equal(failed.ok, false);
        assert.match(failed.error, /offers no clipboard method/);
        assert.deepEqual(world.storage.lastError, EARLIER_FAILURE);

        const copied = await page.copy('offscreen-document');
        assert.deepEqual(copied, {
            ok: true,
            environment: 'service worker',
            strategy: 'offscreen-document',
            method: 'exec-command'
        });
        assert.equal(world.clipboard.text, textOf(world, world.allTabs));
        assert.deepEqual(world.storage.lastError, EARLIER_FAILURE);
        assert.deepEqual(world.action.badgeTexts, []);
    });
});

describe('A clipboard method that ran out of time does nothing afterwards (finding 2)', () => {
    test('an offscreen document that opens too late is closed without getting any text', async () => {
        const { world, main } = createWorld();
        const everything = textOf(world, world.allTabs);
        const selection = [main.tabs[0], main.tabs[1]];
        const opening = world.hold('offscreen.createDocument');

        world.clickAction(main.tabs[0]);
        await world.clock.advance(25_000);
        assert.deepEqual(world.clipboard.writes, [{ text: everything, via: 'page exec-command' }], 'The helper tab copied instead.');

        world.highlight(main.id, selection);
        world.clickAction(main.tabs[0]);
        await settle();
        assert.deepEqual(texts(world), [everything, textOf(world, selection)]);

        await opening.release();
        assert.deepEqual(texts(world), [everything, textOf(world, selection)], 'The late document wrote the old text.');
        assert.equal(world.offscreen.document, null, 'The late document was left open.');
        assert.equal(world.count('offscreen.closeDocument'), 1);
        assert.ok(!world.allTabs.some(isHelperTab));
        assert.deepEqual(world.errors, []);
    });

    test('text that waits for a document that never answers is not delivered later', async () => {
        const { world, main } = createWorld();
        const everything = textOf(world, world.allTabs);
        const selection = [main.tabs[0], main.tabs[1]];
        const delivery = world.hold('runtime.sendMessage', { before: true });

        world.clickAction(main.tabs[0]);
        await world.clock.advance(25_000);
        assert.deepEqual(texts(world), [everything]);
        assert.equal(world.offscreen.document, null, 'The document that did not answer stayed open.');

        world.highlight(main.id, selection);
        world.clickAction(main.tabs[0]);
        await settle();
        await delivery.release();
        assert.deepEqual(texts(world), [everything, textOf(world, selection)]);
    });

    test('a replacement offscreen document ignores text sent to its predecessor', async () => {
        const { world, main } = createWorld();
        const page = world.openOptionsPage(main.id, { script: false });
        const delivery = world.hold('runtime.sendMessage', { before: true });
        const first = page.copy('offscreen-document');
        await world.clock.advance(25_000);
        assert.equal((await first).ok, false);
        assert.equal(world.offscreen.document, null);

        const selection = main.tabs.slice(0, 2);
        world.highlight(main.id, selection);
        const reply = world.hold('runtime.sendMessage');
        const second = page.copy('offscreen-document');
        await reply.called;
        await settle();
        assert.ok(world.offscreen.document);
        assert.equal(world.clipboard.text, textOf(world, selection));

        await delivery.release();
        await reply.release();
        assert.equal((await second).ok, true);
        assert.deepEqual(texts(world), [textOf(world, selection)]);
    });

    test('an answer that comes too late changes nothing, and the fallback says what is uncertain', async () => {
        const { world, main } = createWorld();
        const everything = textOf(world, world.allTabs);
        const selection = [main.tabs[0], main.tabs[1]];
        const answer = world.hold('runtime.sendMessage');

        world.clickAction(main.tabs[0]);
        await world.clock.advance(25_000);
        // The document copied and only its answer is missing, so the helper tab copies the same text again.
        assert.deepEqual(texts(world), [everything, everything]);
        assert.match(world.warnings[0][1][0].message, /^offscreen-document: No answer in time\. The text may have been copied anyway\.$/);
        assert.equal(world.action.badgeText, '');

        world.highlight(main.id, selection);
        world.clickAction(main.tabs[0]);
        await settle();
        await answer.release();
        assert.deepEqual(texts(world), [everything, everything, textOf(world, selection)]);
    });

    test('a slow close neither fails the copy nor repeats it', async () => {
        const { world, main } = createWorld();
        const everything = textOf(world, world.allTabs);
        const selection = [main.tabs[0], main.tabs[1]];
        const closing = world.hold('offscreen.closeDocument');

        world.clickAction(main.tabs[0]);
        await world.clock.advance(60_000);
        assert.deepEqual(texts(world), [everything]);
        assert.deepEqual(outcome(world), { clipboard: everything, failure: null, badge: '', title: TITLE_COPY_ALL });

        // The next copy needs the document too, and waits until the old one is really closed.
        world.highlight(main.id, selection);
        world.clickAction(main.tabs[0]);
        await settle();
        assert.equal(world.count('offscreen.createDocument'), 1);

        await closing.release();
        assert.deepEqual(texts(world), [everything, textOf(world, selection)]);
        assert.deepEqual(world.offscreen, { document: null, created: 2, closed: 2 });
        assert.deepEqual(world.errors, []);
    });

    test('a close that never answers sends the next copy to its fallback, and opens no document later', async () => {
        const { world, main } = createWorld();
        const selection = [main.tabs[0], main.tabs[1]];
        const closing = world.hold('offscreen.closeDocument');

        world.clickAction(main.tabs[0]);
        await settle();
        world.highlight(main.id, selection);
        world.clickAction(main.tabs[0]);
        await world.clock.advance(25_000);
        assert.deepEqual(world.clipboard.writes.at(-1), { text: textOf(world, selection), via: 'page exec-command' });
        assert.match(world.warnings[0][1][0].message, /Timed out while opening the offscreen document\./);

        await closing.release();
        assert.equal(world.count('offscreen.createDocument'), 1, 'The copy that gave up opened a document after all.');
        assert.equal(world.offscreen.document, null);
    });

    test('a document left over from a stopped service worker is closed and replaced', async () => {
        const { world, main } = createWorld({}, (browser) => browser.leaveOffscreenDocument());

        world.clickAction(main.tabs[0]);
        await settle();

        assert.deepEqual(world.clipboard.writes, [{ text: textOf(world, world.allTabs), via: 'page exec-command' }]);
        assert.equal(world.count('offscreen.closeDocument'), 2, 'One close for the leftover, one for the new document.');
        assert.equal(world.offscreen.document, null);
    });

    test('a leftover document is replaced even if the browser cannot say whether one exists', async () => {
        const { world, main } = createWorld({ getContexts: false }, (browser) => browser.leaveOffscreenDocument());

        world.clickAction(main.tabs[0]);
        await settle();

        assert.deepEqual(world.clipboard.writes, [{ text: textOf(world, world.allTabs), via: 'page exec-command' }]);
        assert.equal(world.offscreen.document, null);
    });

    test('a document that fails to open for another reason is not taken for a leftover', async () => {
        const { world, main } = createWorld();
        world.fail('offscreen.createDocument', 'Offscreen documents are disabled.');

        world.clickAction(main.tabs[0]);
        await settle();

        assert.equal(world.count('offscreen.closeDocument'), 0, 'There was no document to close.');
        assert.equal(world.count('offscreen.createDocument'), 1);
        assert.equal(world.clipboard.text, textOf(world, world.allTabs), 'The helper tab copied instead.');
        assert.match(world.warnings[0][1][0].message, /^offscreen-document: Offscreen documents are disabled\.$/);
    });

    test('the record tells a method that may have copied from methods that failed', async () => {
        const { world, main } = createWorld({ clipboardApi: true });
        world.hold('clipboard.writeText');
        breakClipboard(world);

        world.clickAction(main.tabs[0]);
        await world.clock.advance(10_000);

        assert.deepEqual(world.storage.lastError.message.split('\n'), [
            'No clipboard method confirmed the copy. One that did not answer in time may have copied the tabs anyway.',
            '- clipboard-api: No answer in time. The text may have been copied anyway.',
            '- offscreen-document: Offscreen documents are broken.',
            '- helper-tab: Tabs are broken.'
        ]);
    });

    test('the record says so when every method failed for certain', async () => {
        const { world, main } = createWorld({ clipboardApi: true });
        world.fail('clipboard.writeText', 'Write permission denied.');
        breakClipboard(world);

        world.clickAction(main.tabs[0]);
        await settle();

        assert.deepEqual(world.storage.lastError.message.split('\n'), [
            'Every clipboard method failed.',
            '- clipboard-api: Write permission denied.',
            '- offscreen-document: Offscreen documents are broken.',
            '- helper-tab: Tabs are broken.'
        ]);
    });
});

describe("Tabbard's helper tab is not copied (finding 4)", () => {
    test('a Firefox helper still waiting for creation and loading at timeout is not a user blank tab', async () => {
        const { world, main, other } = createWorld({ kind: 'firefox' });
        const page = world.openOptionsPage(main.id, { script: false });
        const blank = { url: 'about:blank', title: 'New Tab', status: 'loading' };
        world.addTab(main.id, blank);
        const expected = world.allTabs;
        const opening = world.hold('tabs.create');
        const loading = world.hold('page.load');
        const first = page.copy('helper-tab');
        await loading.called;
        assert.equal(main.tabs.at(-1).url, 'about:blank');
        assert.equal(main.tabs.at(-1).pendingUrl, undefined);
        // By the time of the next click only the ID from onCreated distinguishes the helper.
        main.tabs.at(-1).title = blank.title;
        expected.push(world.addTab(other.id, blank));

        const second = page.copy();
        await world.clock.advance(25_000);
        assert.equal((await first).ok, false);
        assert.equal((await second).ok, true);
        assert.deepEqual(texts(world), [textOf(world, expected)]);

        await opening.release();
        await loading.release();
        assert.deepEqual(world.allTabs, expected);
        assert.deepEqual(texts(world), [textOf(world, expected)]);
    });

    test('a blank tab created while a Firefox helper is pending stays in the queued copy', async () => {
        const { world, main } = createWorld({ kind: 'firefox' });
        const page = world.openOptionsPage(main.id, { script: false });
        const opening = world.hold('tabs.create', { before: true });
        const first = page.copy('helper-tab');
        await opening.called;

        world.addTab(main.id, { url: 'about:blank', title: 'New Tab', status: 'loading' });
        const expected = textOf(world, world.allTabs);
        const second = page.copy();
        await world.clock.advance(25_000);
        assert.equal((await first).ok, false);
        assert.equal((await second).ok, true);
        assert.deepEqual(texts(world), [expected]);

        await opening.release();
        assert.equal(textOf(world, world.allTabs), expected);
        assert.deepEqual(texts(world), [expected]);
    });

    test('a helper that never opened does not claim a blank tab created after timeout', async () => {
        const { world, main } = createWorld({ kind: 'firefox' });
        const page = world.openOptionsPage(main.id, { script: false });
        const opening = world.hold('tabs.create', { before: true });
        const first = page.copy('helper-tab');
        await world.clock.advance(25_000);
        assert.equal((await first).ok, false);

        world.addTab(main.id, { url: 'about:blank', title: 'New Tab', status: 'loading' });
        await page.copy();
        assert.equal(world.clipboard.text, textOf(world, world.allTabs));
        await opening.reject(new Error('The tab could not open.'));
    });

    for (const kind of ['chrome', 'firefox']) {
        for (const currentWindowOnly of [false, true]) {
            test(`a copy during a ${kind} helper tab leaves it out of ${currentWindowOnly ? 'the current window' : 'all windows'}`, async () => {
                const world = new FakeBrowser({ kind });
                const main = world.addWindow([
                    site('a'),
                    { url: 'chrome-extension://anotherextension/clipboard.html?session=1', title: 'Page of another extension' },
                    { url: 'https://clipboard.example/clipboard.html?session=2', title: 'Site with a similar address' }
                ]);
                world.addWindow([site('d')]);
                world.storage.copyOnlyCurrentWindow = currentWindowOnly;
                world.startBackground();
                const page = world.openOptionsPage(main.id, { script: false });
                const expected = textOf(world, currentWindowOnly ? [...main.tabs] : world.allTabs);

                const loading = world.hold('page.load');
                const first = page.copy('helper-tab');
                await loading.called;
                assert.ok(world.allTabs.some((tab) => tab !== page.tab && !expected.includes(tab.title || 'no title')), 'The helper tab is open.');
                world.clickAction(main.tabs[0]);
                await settle();
                await loading.release();

                assert.equal((await first).ok, true);
                await settle();
                assert.equal(world.clipboard.text, expected);
                assert.equal(world.allTabs.length, 5, 'The helper tab is closed again.');
            });
        }
    }
});

describe('Tabs without an address (finding 5)', () => {
    const empty = { url: '', title: '' };

    /** One window, an earlier failure on record and on the toolbar button, and text on the clipboard. */
    async function createSingleWindow(tabs, dontCopyTitles) {
        const world = new FakeBrowser();
        const win = world.addWindow(tabs);
        world.storage.dontCopyTitles = dontCopyTitles;
        world.storage.lastError = EARLIER_FAILURE;
        world.clipboard.text = 'Text from before.';
        world.startBackground();
        world.startup();
        await settle();
        assert.equal(world.action.badgeText, '!');
        return { world, win };
    }

    for (const dontCopyTitles of [false, true]) {
        const format = dontCopyTitles ? 'addresses only' : 'titles and addresses';

        for (const [name, tabs] of [['one tab', [empty]], ['several tabs', [empty, empty, empty]]]) {
            test(`${name} without an address: the clipboard stays and the copy fails (${format})`, async () => {
                const { world, win } = await createSingleWindow(tabs, dontCopyTitles);

                world.clickAction(win.tabs[0]);
                await settle();

                assert.deepEqual(world.clipboard.writes, []);
                assert.deepEqual(outcome(world), {
                    clipboard: 'Text from before.',
                    failure: 'There was nothing to copy: the browser gave no address for any of the tabs.',
                    badge: '!',
                    title: TITLE_COPY_ALL + HINT_SAVED
                });
                assert.notEqual(world.storage.lastError.time, EARLIER_FAILURE.time, 'The record is the one of this copy.');
            });
        }

        test(`tabs without an address are left out, and so are their line breaks (${format})`, async () => {
            const { world, win } = await createSingleWindow([site('a'), empty, site('b'), empty], dontCopyTitles);

            world.clickAction(win.tabs[0]);
            await settle();

            assert.deepEqual(outcome(world), {
                clipboard: textOf(world, [win.tabs[0], win.tabs[2]], { titles: !dontCopyTitles }),
                failure: null,
                badge: '',
                title: TITLE_COPY_ALL
            });
        });

        test(`a tab that is still loading is copied with the address it is going to (${format})`, async () => {
            const { world, win } = await createSingleWindow([{ url: '', pendingUrl: 'https://pending.example/', title: 'Loading' }], dontCopyTitles);

            world.clickAction(win.tabs[0]);
            await settle();

            assert.equal(world.clipboard.text, dontCopyTitles ? 'https://pending.example/' : 'Loading\r\nhttps://pending.example/');
            assert.equal(world.storage.lastError, undefined);
        });
    }

    test('a selection is not widened to all tabs because one of its tabs has no address', async () => {
        const { world, main } = createWorld();
        main.tabs[1].url = '';

        world.highlight(main.id, [main.tabs[1], main.tabs[2]]);
        world.clickAction(main.tabs[1]);
        await settle();

        assert.equal(world.clipboard.text, textOf(world, [main.tabs[2]]));
    });

    test('a selection without any address fails instead of copying all tabs', async () => {
        const { world, main } = createWorld();
        main.tabs[1].url = '';
        main.tabs[2].url = '';

        world.highlight(main.id, [main.tabs[1], main.tabs[2]]);
        world.clickAction(main.tabs[1]);
        await settle();

        assert.deepEqual(world.clipboard.writes, []);
        assert.match(world.storage.lastError.message, /^There was nothing to copy/);
    });
});

describe('The titles describe the focused window (finding 6)', () => {
    const titles = (world) => ({ button: world.action.title, menu: world.menu.get(MENU_ITEM_ID).title });

    test('a selection in another window does not change the titles', async () => {
        const { world, main, other } = createWorld();
        world.focus(main.id);
        await settle();

        world.highlight(other.id, [other.tabs[0], other.tabs[1]]);
        await settle();
        assert.deepEqual(titles(world), { button: TITLE_COPY_ALL, menu: TITLE_COPY_ALL });

        world.clickAction(main.tabs[0]);
        await settle();
        assert.equal(world.clipboard.text, textOf(world, world.allTabs), 'The click copies what the title says.');

        world.focus(other.id);
        await settle();
        assert.deepEqual(titles(world), { button: TITLE_COPY_SELECTED, menu: TITLE_COPY_SELECTED });
    });

    test('before any focus change, the titles come from the focused window, not from the event', async () => {
        const { world, other } = createWorld();

        world.highlight(other.id, [other.tabs[0], other.tabs[1]]);
        await settle();

        assert.deepEqual(titles(world), { button: TITLE_COPY_ALL, menu: TITLE_COPY_ALL });
    });

    test('a selection in a window that got the focus without an event still shows in the titles', async () => {
        const { world, main, other } = createWorld();
        world.focus(main.id);
        await settle();

        world.lastFocusedWindowId = other.id; // Some window managers don't report every change.
        world.highlight(other.id, [other.tabs[0], other.tabs[1]]);
        await settle();
        assert.deepEqual(titles(world), { button: TITLE_COPY_SELECTED, menu: TITLE_COPY_SELECTED });

        // From now on the extension knows the window, and needs no question for its events.
        const questions = world.count('tabs.query');
        world.highlight(other.id, [other.tabs[0]]);
        await settle();
        assert.deepEqual(titles(world), { button: TITLE_COPY_ALL, menu: TITLE_COPY_ALL });
        assert.equal(world.count('tabs.query'), questions);
    });

    for (const failed of [false, true]) {
        const hint = failed ? HINT_SAVED : '';

        /** Starts with a selection in one window, and focuses that window last or first. */
        async function focusBoth(selectedLast) {
            const { world, main, other } = createWorld({}, (browser) => {
                if (failed) {
                    browser.storage.lastError = EARLIER_FAILURE;
                }
            });
            world.startup();
            await settle();
            world.highlight(other.id, [other.tabs[0], other.tabs[1]]);
            await settle();

            const [first, last] = selectedLast ? [main, other] : [other, main];
            const slow = world.hold('tabs.query');
            world.focus(first.id);
            await slow.called;
            world.focus(last.id);
            await settle();
            await slow.release();
            return world;
        }

        test(`a late answer about the window focused before does not replace "selected"${failed ? ', with the error hint' : ''}`, async () => {
            const world = await focusBoth(true);
            assert.deepEqual(titles(world), { button: TITLE_COPY_SELECTED + hint, menu: TITLE_COPY_SELECTED });
        });

        test(`a late answer about the window focused before does not replace "all"${failed ? ', with the error hint' : ''}`, async () => {
            const world = await focusBoth(false);
            assert.deepEqual(titles(world), { button: TITLE_COPY_ALL + hint, menu: TITLE_COPY_ALL });
        });
    }

    test('a late answer about the focused window does not replace a newer selection in it', async () => {
        const { world, main } = createWorld();
        const slow = world.hold('tabs.query');
        world.focus(main.id);
        await slow.called;

        world.highlight(main.id, [main.tabs[0], main.tabs[1]]);
        await settle();
        await slow.release();

        assert.deepEqual(titles(world), { button: TITLE_COPY_SELECTED, menu: TITLE_COPY_SELECTED });
    });

    test('tab switches that leave the titles as they are update nothing', async () => {
        const { world, main } = createWorld();
        world.focus(main.id);
        await settle();
        const updates = () => world.count('action.setTitle') + world.count('contextMenus.update');
        const before = updates();

        world.highlight(main.id, [main.tabs[1]]);
        world.highlight(main.id, [main.tabs[2]]);
        await settle();

        assert.equal(updates(), before);
    });
});

describe('The error badge follows the last copy (finding 7)', () => {
    test('a failure whose details could not be saved is cleared by the next copy', async () => {
        const { world, main } = createWorld();
        breakClipboard(world);
        world.fail('storage.local.set', 'The disk is full.');

        world.clickAction(main.tabs[0]);
        await settle();
        assert.deepEqual(outcome(world), {
            clipboard: null,
            failure: null,
            badge: '!',
            title: TITLE_COPY_ALL + HINT_UNSAVED
        });

        world.clickAction(main.tabs[0]);
        await settle();
        assert.equal(world.count('storage.local.remove'), 1);
        assert.deepEqual(outcome(world), {
            clipboard: textOf(world, world.allTabs),
            failure: null,
            badge: '',
            title: TITLE_COPY_ALL
        });
    });

    test('that failure is still cleared after the background script was stopped meanwhile', async () => {
        const { world, main } = createWorld();
        breakClipboard(world);
        world.fail('storage.local.set', 'The disk is full.');
        world.clickAction(main.tabs[0]);
        await settle();

        world.startBackground();
        world.focus(main.id);
        await settle();
        assert.equal(world.action.title, TITLE_COPY_ALL + HINT_UNSAVED);

        world.clickAction(main.tabs[0]);
        await settle();
        assert.deepEqual(outcome(world), {
            clipboard: textOf(world, world.allTabs),
            failure: null,
            badge: '',
            title: TITLE_COPY_ALL
        });
    });

    test('the tooltip still points to the options when only the newer details could not be saved', async () => {
        const { world, main } = createWorld({}, (browser) => {
            browser.storage.lastError = EARLIER_FAILURE;
        });
        world.startup();
        await settle();
        breakClipboard(world);
        world.fail('storage.local.set', 'The disk is full.');

        world.clickAction(main.tabs[0]);
        await settle();

        assert.deepEqual(world.storage.lastError, EARLIER_FAILURE);
        assert.equal(world.action.title, TITLE_COPY_ALL + HINT_SAVED);

        const page = world.openOptionsPage(main.id);
        await settle();
        page.click('problem-dismiss');
        await settle();
        assert.equal(world.action.badgeText, '');
    });

    test('a saved failure is cleared by the next copy', async () => {
        const { world, main } = createWorld();
        breakClipboard(world);
        world.clickAction(main.tabs[0]);
        await settle();
        assert.deepEqual(outcome(world), {
            clipboard: null,
            failure: 'Every clipboard method failed.\n- offscreen-document: Offscreen documents are broken.\n- helper-tab: Tabs are broken.',
            badge: '!',
            title: TITLE_COPY_ALL + HINT_SAVED
        });

        world.clickAction(main.tabs[0]);
        await settle();
        assert.deepEqual(outcome(world), {
            clipboard: textOf(world, world.allTabs),
            failure: null,
            badge: '',
            title: TITLE_COPY_ALL
        });
    });

    test('a saved failure is cleared when the options page dismisses it', async () => {
        const { world, main } = createWorld();
        breakClipboard(world);
        world.clickAction(main.tabs[0]);
        await settle();
        const page = world.openOptionsPage(main.id);
        await settle();
        assert.equal(page.element('problem').hidden, false);

        page.click('problem-dismiss');
        await settle();

        assert.equal(page.element('problem').hidden, true);
        assert.deepEqual(outcome(world), { clipboard: null, failure: null, badge: '', title: TITLE_COPY_ALL });
    });

    test('a record that could not be removed keeps its badge until it is removed', async () => {
        const { world, main } = createWorld();
        breakClipboard(world);
        world.clickAction(main.tabs[0]);
        await settle();
        world.fail('storage.local.remove', 'The disk is read-only.');

        world.clickAction(main.tabs[0]);
        await settle();
        assert.equal(world.clipboard.text, textOf(world, world.allTabs));
        assert.match(world.storage.lastError.message, /^Every clipboard method failed/);
        assert.equal(world.action.badgeText, '!');
        assert.equal(world.errors.at(-1)[0].message, 'The disk is read-only.');

        world.clickAction(main.tabs[0]);
        await settle();
        assert.deepEqual(outcome(world), {
            clipboard: textOf(world, world.allTabs),
            failure: null,
            badge: '',
            title: TITLE_COPY_ALL
        });
    });

    test('the late event of an older success does not clear a newer failure', async () => {
        const { world, main } = createWorld({ storageEventsAfterReply: true }, (browser) => {
            browser.storage.lastError = EARLIER_FAILURE;
        });
        world.startup();
        await settle();
        world.pass('offscreen.createDocument');
        breakClipboard(world);
        world.fail('storage.local.set', 'The disk is full.');

        world.clickAction(main.tabs[0]);
        world.clickAction(main.tabs[0]);
        await settle();

        assert.deepEqual(world.action.badgeTexts, ['!', '', '!']);
        assert.equal(world.action.title, TITLE_COPY_ALL + HINT_UNSAVED);
    });

    test('late save and removal events together do not hide a newer unsaved failure', async () => {
        const { world, main } = createWorld({ storageEventsAfterReply: true });
        world.fail('windows.getAll', 'First failure.');
        world.pass('windows.getAll');
        world.fail('windows.getAll', 'Last failure.');
        world.pass('storage.local.set');
        world.fail('storage.local.set', 'The disk is full.');

        world.clickAction(main.tabs[0]);
        world.clickAction(main.tabs[0]);
        world.clickAction(main.tabs[0]);
        await settle();

        assert.equal(world.storage.lastError, undefined);
        assert.deepEqual(world.action.badgeTexts, ['!', '', '!']);
        assert.equal(world.action.title, TITLE_COPY_ALL + HINT_UNSAVED);
    });

    for (const failing of [true, false]) {
        test(`a rejected badge ${failing ? 'update' : 'clear'} is retried on the next identical outcome`, async () => {
            const { world, main } = createWorld();
            if (!failing) {
                breakClipboard(world);
                world.clickAction(main.tabs[0]);
                await settle();
            }
            const copy = async () => {
                if (failing) {
                    breakClipboard(world);
                }
                world.clickAction(main.tabs[0]);
                await settle();
            };
            world.fail('action.setBadgeText', 'Toolbar unavailable.', Infinity);
            await copy();
            assert.equal(world.action.badgeText, failing ? '' : '!');

            world.repair('action.setBadgeText');
            await copy();
            assert.equal(world.action.badgeText, failing ? '!' : '');
            assert.equal(world.action.title, TITLE_COPY_ALL + (failing ? HINT_SAVED : ''));
        });
    }

    test('a record whose details change updates neither the badge nor the titles again', async () => {
        const { world, main } = createWorld();
        breakClipboard(world);
        world.clickAction(main.tabs[0]);
        await settle();
        const presentation = () => ['action.setBadgeText', 'action.setTitle', 'contextMenus.update', 'tabs.query']
            .map((name) => world.count(name));
        const before = presentation();

        const page = world.openOptionsPage(main.id, { script: false });
        breakClipboard(world);
        world.clickAction(main.tabs[0]);
        await settle();

        assert.match(world.storage.lastError.message, /^Every clipboard method failed/);
        // The second copy asked for the highlighted tabs once; nothing else was refreshed.
        assert.deepEqual(presentation(), [before[0], before[1], before[2], before[3] + 1]);
        assert.ok(page);
    });
});

describe('The helper tab announces itself (finding 10)', () => {
    /** A Chrome whose only clipboard method is the helper tab. */
    const createHelperWorld = () => createWorld({ offscreen: false });

    test('a tab that is ready before the browser reports it as created still copies', async () => {
        const { world, main } = createHelperWorld();
        const opening = world.hold('tabs.create');

        world.clickAction(main.tabs[0]);
        await settle();
        assert.equal(world.count('page.runtime.sendMessage'), 1, 'The tab has announced itself.');
        assert.deepEqual(world.clipboard.writes, []);

        await opening.release();
        assert.equal(world.clipboard.text, textOf(world, world.allTabs));
        assert.ok(!world.allTabs.some(isHelperTab));
    });

    test('a tab that opens after the time is up is closed, and nothing waits for it any more', async () => {
        const { world, main } = createHelperWorld();
        const opening = world.hold('tabs.create');

        world.clickAction(main.tabs[0]);
        await world.clock.advance(25_000);
        assert.equal(world.storage.lastError.message, 'Every clipboard method failed.\n- helper-tab: Timed out while opening the helper tab.');
        assert.equal(world.inspect('clipboardPageWaiters.size'), 0);
        assert.deepEqual(takeUnhandledRejections(), []);
        assert.ok(world.allTabs.some(isHelperTab), 'The tab exists, but the browser has not said so yet.');

        await opening.release();
        assert.ok(!world.allTabs.some(isHelperTab), 'The late tab was left open.');
        assert.deepEqual(world.clipboard.writes, []);
    });

    test('a tab that fails to open after the time is up leaves nothing behind', async () => {
        const { world, main } = createHelperWorld();
        const opening = world.hold('tabs.create', { before: true });

        world.clickAction(main.tabs[0]);
        await world.clock.advance(25_000);
        await opening.reject(new Error('The window was closed.'));

        assert.equal(world.inspect('clipboardPageWaiters.size'), 0);
        assert.equal(world.count('tabs.remove'), 0);
        assert.equal(world.allTabs.length, 5);
    });

    test('a tab that cannot announce itself logs why, and is closed when the time is up', async () => {
        const { world, main } = createHelperWorld();
        world.fail('page.runtime.sendMessage', 'The background script is gone.');

        world.clickAction(main.tabs[0]);
        await settle();
        assert.match(world.errors[0][0], /could not tell background\.js that it is ready/);
        assert.equal(world.errors[0][1].message, 'The background script is gone.');

        await world.clock.advance(25_000);
        assert.equal(world.storage.lastError.message,
            'Every clipboard method failed.\n- helper-tab: Timed out while waiting for the helper tab to load.');
        assert.ok(!world.allTabs.some(isHelperTab));
    });
});

describe('Context menu errors (finding 11)', () => {
    const CALLBACK_ONLY = { browserNamespace: false, callbackMenus: true };

    test('a menu that cannot be created does not keep the badge and the tooltip from coming back', async () => {
        const { world } = createWorld({ menuInstalled: false }, (browser) => {
            browser.storage.lastError = EARLIER_FAILURE;
        });
        world.fail('contextMenus.create', 'Menus are broken.', 2);

        world.install();
        await settle();

        assert.equal(world.menu.size, 0);
        assert.match(world.errors[0][0], /could not create its context menu item/);
        assert.equal(world.action.badgeText, '!');
        assert.equal(world.action.title, TITLE_COPY_ALL + HINT_SAVED);
    });

    test('a browser that rejects the tab menu still gets the page menu', async () => {
        const { world } = createWorld({ menuInstalled: false, tabContext: false, contextTypes: false });

        world.install();
        await settle();

        assert.deepEqual(world.menu.get(MENU_ITEM_ID), { title: TITLE_COPY_ALL, contexts: ['page'] });
        assert.equal(world.warnings.length, 1);
    });

    test('a browser that lists its menu contexts is not asked for one that it lacks', async () => {
        const { world } = createWorld({ menuInstalled: false, tabContext: false });

        world.install();
        await settle();

        assert.deepEqual(world.menu.get(MENU_ITEM_ID), { title: TITLE_COPY_ALL, contexts: ['page'] });
        assert.deepEqual(world.warnings, []);
    });

    test('the old menu item is gone before the new one is created, also without promises', async () => {
        const { world } = createWorld(CALLBACK_ONLY);
        const removal = world.hold('contextMenus.removeAll', { before: true });

        world.install();
        await settle();
        assert.equal(world.count('contextMenus.create'), 0, 'The item was created while the old one still existed.');

        await removal.release();
        assert.deepEqual(world.menu.get(MENU_ITEM_ID), { title: TITLE_COPY_ALL, contexts: ['tab', 'page'] });
        assert.deepEqual(world.errors, []);
    });

    test('a title that failed to update without promises is not taken for updated', async () => {
        const { world, main } = createWorld(CALLBACK_ONLY);
        const selection = [main.tabs[0], main.tabs[1]];
        world.focus(main.id);
        await settle();

        world.menu.clear(); // For example after an install that could not create the item.
        const update = world.hold('contextMenus.update');
        world.highlight(main.id, selection);
        await settle();
        await update.release();
        assert.deepEqual(world.uncheckedLastErrors, [], 'Nothing looked at the error of the update.');
        assert.equal(world.errors[0][0].message, `Cannot find menu item with id ${MENU_ITEM_ID}`);

        world.menu.set(MENU_ITEM_ID, { title: TITLE_COPY_ALL, contexts: ['page'] });
        world.highlight(main.id, selection);
        await settle();
        assert.equal(world.menu.get(MENU_ITEM_ID).title, TITLE_COPY_SELECTED, 'The same title was not tried again.');
    });

    for (const [name, config, expected] of [
        ['a browser with its own browser namespace', {}, []],
        ['Firefox', { kind: 'firefox' }, []],
        ['a Chrome with callbacks only', CALLBACK_ONLY, ['contextMenus.removeAll', 'contextMenus.update']]
    ]) {
        test(`${name} gets ${expected.length ? 'one call with a callback' : 'calls for promises'}`, async () => {
            const { world, main } = createWorld(config);

            world.install();
            await settle();
            world.focus(main.id);
            world.highlight(main.id, [main.tabs[0], main.tabs[1]]);
            await settle();

            assert.deepEqual([...new Set(world.menuCallsWithCallback)], expected);
            assert.equal(world.menu.get(MENU_ITEM_ID).title, TITLE_COPY_SELECTED);
            assert.deepEqual(world.uncheckedLastErrors, []);
        });
    }
});

describe('What a copy asks the browser for', () => {
    const TAB_CALLS = ['tabs.query', 'windows.get', 'windows.getLastFocused', 'windows.getAll'];
    const tabCalls = (world) => Object.fromEntries(TAB_CALLS.map((name) => [name, world.count(name)]).filter(([, count]) => count > 0));

    test('all windows: the highlighted tabs of the clicked window, then every window once', async () => {
        const { world, main } = createWorld();
        world.clickAction(main.tabs[0]);
        await settle();

        assert.equal(world.clipboard.text, textOf(world, world.allTabs));
        assert.deepEqual(tabCalls(world), { 'tabs.query': 1, 'windows.getAll': 1 });
    });

    test('a selection: only its own tabs', async () => {
        const { world, main } = createWorld();
        const selection = [main.tabs[2], main.tabs[0]];
        world.focus(main.id);
        world.highlight(main.id, selection);
        await settle();
        const before = world.count('tabs.query');

        world.clickAction(main.tabs[0]);
        await settle();

        assert.equal(world.clipboard.text, textOf(world, [main.tabs[0], main.tabs[2]]), 'In the order of the tab strip.');
        assert.deepEqual(tabCalls(world), { 'tabs.query': before + 1 });
    });

    test('the current window: its highlighted tabs, then the window once', async () => {
        const { world, other } = createWorld({}, (browser) => {
            browser.storage.copyOnlyCurrentWindow = true;
        });
        world.clickAction(other.tabs[0]);
        await settle();

        assert.equal(world.clipboard.text, textOf(world, other.tabs));
        assert.deepEqual(tabCalls(world), { 'tabs.query': 1, 'windows.get': 1 });
    });

    test('a menu click names its tab like the toolbar button does', async () => {
        const { world, other } = createWorld({}, (browser) => {
            browser.storage.copyOnlyCurrentWindow = true;
        });
        world.clickMenu(other.tabs[1]);
        await settle();

        assert.equal(world.clipboard.text, textOf(world, other.tabs));
    });

    test('a menu click without a tab copies from the window that had the focus last', async () => {
        const { world, other } = createWorld({}, (browser) => {
            browser.storage.copyOnlyCurrentWindow = true;
        });
        world.focus(other.id);
        await settle();
        const before = world.count('tabs.query');

        world.clickMenu();
        await settle();

        assert.equal(world.clipboard.text, textOf(world, other.tabs));
        assert.deepEqual(tabCalls(world), { 'tabs.query': before, 'windows.getLastFocused': 1 });
    });

    test('a menu click without a tab finds a selection in that window', async () => {
        const { world, other } = createWorld();
        world.highlight(other.id, [other.tabs[0], other.tabs[1]]);
        world.focus(other.id);
        await settle();

        world.clickMenu();
        await settle();

        assert.equal(world.clipboard.text, textOf(world, other.tabs));
        assert.equal(world.count('windows.getAll'), 0);
    });

    test('a copy reads storage once, also when the background script has just started', async () => {
        const { world, main } = createWorld();

        world.clickAction(main.tabs[0]);
        await settle();
        assert.equal(world.count('storage.local.get'), 1);
        assert.equal(world.count('action.getBadgeText'), 1);

        world.clickAction(main.tabs[0]);
        await settle();
        assert.equal(world.count('storage.local.get'), 2);
        assert.equal(world.count('action.getBadgeText'), 1, 'The failure state is known by now.');
    });

    test('title updates that start together read the failure state once', async () => {
        const { world, main, other } = createWorld();

        world.focus(main.id);
        world.focus(other.id);
        world.highlight(other.id, [other.tabs[0], other.tabs[1]]);
        await settle();

        assert.equal(world.count('storage.local.get'), 1);
        assert.equal(world.action.title, TITLE_COPY_SELECTED);
    });
});

describe('The copied text', () => {
    for (const selected of [false, true]) {
        for (const currentWindowOnly of [false, true]) {
            for (const dontCopyTitles of [false, true]) {
                const name = [
                    selected ? 'selected tabs' : 'no selection',
                    currentWindowOnly ? 'current window' : 'all windows',
                    dontCopyTitles ? 'addresses only' : 'titles and addresses'
                ].join(', ');

                test(name, async () => {
                    const { world, main } = createWorld({}, (browser) => {
                        Object.assign(browser.storage, { currentWindowOnly, dontCopyTitles, copyOnlyCurrentWindow: currentWindowOnly });
                    });
                    const selection = [main.tabs[0], main.tabs[2]];
                    if (selected) {
                        world.highlight(main.id, selection);
                    }

                    world.clickAction(main.tabs[0]);
                    await settle();

                    const tabs = selected ? selection : currentWindowOnly ? main.tabs : world.allTabs;
                    assert.equal(world.clipboard.text, textOf(world, tabs, { titles: !dontCopyTitles }));
                });
            }
        }
    }

    test('lines end with LF outside Windows', async () => {
        const { world, main } = createWorld({ os: 'linux' });

        world.clickAction(main.tabs[0]);
        await settle();

        assert.equal(world.clipboard.text, world.allTabs.map((tab) => `${tab.title}\n${tab.url}`).join('\n\n'));
    });

    test('a Firefox event page copies with the Clipboard API of its own document', async () => {
        const { world, main } = createWorld({ kind: 'firefox' });
        const page = world.openOptionsPage(main.id, { script: false });

        assert.deepEqual(await page.send({ type: 'get-diagnostics' }), {
            environment: 'document',
            strategies: ['clipboard-api', 'exec-command', 'helper-tab']
        });
        assert.deepEqual(await page.copy(), { ok: true, environment: 'document', strategy: 'clipboard-api' });
        assert.deepEqual(await page.copy('exec-command'), { ok: true, environment: 'document', strategy: 'exec-command' });
        assert.deepEqual(world.clipboard.writes.map((write) => write.via), ['background clipboard-api', 'background exec-command']);
    });
});
