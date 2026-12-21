// Regression tests for the options page: options.js runs against the elements of
// options.html in the simulated browser of fake-browser.mjs, next to background.js.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, describe, test } from 'node:test';
import { FakeBrowser, settle, site, takeUnhandledRejections, textOf } from './fake-browser.mjs';

const CURRENT_WINDOW = 'copyonlycurrentwindow';
const SHORTENED_MARK = '\n[Shortened. The Tabbard options page shows the complete details.]';
const MAX_REPORT_URL_LENGTH = 6000;
const FAILURE = {
    time: '2026-12-20T10:00:00.000Z',
    message: 'Every clipboard method failed.\n- helper-tab: Tabs are broken.',
    extensionVersion: '3.0.0',
    browser: 'Chromium 162.0.8229.0',
    os: 'win x86-64',
    environment: 'service worker'
};

/**
 * A browser with two windows, running background.js, and the options page open in the first.
 * @param {(world: FakeBrowser) => void} [prepare] - Runs before the options page opens.
 */
async function openOptions(prepare) {
    const world = new FakeBrowser();
    const main = world.addWindow([site('a'), site('b')]);
    const other = world.addWindow([site('d')]);
    prepare?.(world);
    world.startBackground();
    const page = world.openOptionsPage(main.id);
    await settle();
    return { world, main, other, page };
}

/**
 * Checks that the next copy does what the checkbox for the current window says.
 */
async function assertCopyMatchesCheckbox(world, page, main) {
    world.clickAction(main.tabs[0]);
    await settle();
    const tabs = page.element(CURRENT_WINDOW).checked ? main.tabs : world.allTabs;
    assert.equal(world.clipboard.text, textOf(world, tabs), 'The copy does not do what the checkbox says.');
}

afterEach(async () => {
    await settle();
    assert.deepEqual(takeUnhandledRejections(), [], 'A promise was rejected and nothing handled it.');
});

describe('Settings that could not be loaded or saved (finding 8)', () => {
    test('the saved settings show, and the checkboxes work, once they are loaded', async () => {
        const { page } = await openOptions((world) => {
            world.storage.dontCopyTitles = true;
        });

        assert.deepEqual(
            ['dontcopytitles', CURRENT_WINDOW].map((id) => [page.element(id).checked, page.element(id).disabled]),
            [[true, false], [false, false]]
        );
        assert.equal(page.element('status').hidden, true);
        assert.equal(page.element('problem').hidden, true);
    });

    test('a setting that could not be saved goes back to what is in use, and the page says so', async () => {
        const { world, main, page } = await openOptions();
        world.fail('options.storage.local.set', 'The disk is full.');

        page.toggle(CURRENT_WINDOW);
        await settle();

        assert.equal(page.element(CURRENT_WINDOW).checked, false);
        assert.equal(page.element('status').hidden, false);
        assert.equal(page.element('status').textContent,
            'Tabbard could not save that setting. The checkbox shows the setting that is in use. (The disk is full.)');
        await assertCopyMatchesCheckbox(world, page, main);

        page.toggle(CURRENT_WINDOW);
        await settle();
        assert.equal(page.element(CURRENT_WINDOW).checked, true);
        assert.equal(page.element('status').hidden, true, 'The message stayed after the setting was saved.');
        await assertCopyMatchesCheckbox(world, page, main);
    });

    test('a save that fails late does not undo a newer change', async () => {
        const { world, main, page } = await openOptions();
        const first = world.hold('options.storage.local.set', { before: true });
        page.toggle(CURRENT_WINDOW);
        page.toggle(CURRENT_WINDOW);
        await settle();
        const third = world.hold('options.storage.local.set', { before: true });
        page.toggle(CURRENT_WINDOW);

        await first.reject(new Error('The disk was busy.'));
        assert.equal(page.element(CURRENT_WINDOW).checked, true, 'The first save undid the newest change.');
        assert.equal(page.element('status').hidden, true);

        await third.release();
        assert.equal(world.storage.copyOnlyCurrentWindow, true);
        await assertCopyMatchesCheckbox(world, page, main);
    });

    test('a save that fails does not undo the change of another options page', async () => {
        const { world, main, other, page } = await openOptions();
        const elsewhere = world.openOptionsPage(other.id);
        await settle();
        const saving = world.hold('options.storage.local.set', { before: true });
        page.toggle(CURRENT_WINDOW);
        elsewhere.toggle(CURRENT_WINDOW);
        await settle();
        assert.equal(world.storage.copyOnlyCurrentWindow, true);

        await saving.reject(new Error('The disk is full.'));

        assert.equal(page.element(CURRENT_WINDOW).checked, true, 'The checkbox went back to a setting that is not in use.');
        assert.equal(page.element('status').hidden, false);
        await assertCopyMatchesCheckbox(world, page, main);
    });

    test('a recovery read cannot undo a newer storage event for the same setting', async () => {
        const { world, main, other, page } = await openOptions();
        const elsewhere = world.openOptionsPage(other.id);
        await settle();
        world.fail('options.storage.local.set', 'The disk is full.');
        const recovery = world.hold('options.storage.local.get');
        page.toggle(CURRENT_WINDOW);
        await recovery.called;

        elsewhere.toggle(CURRENT_WINDOW);
        await settle();
        await recovery.release();

        assert.equal(page.element(CURRENT_WINDOW).checked, true);
        assert.equal(page.element('status').hidden, false);
        await assertCopyMatchesCheckbox(world, page, main);
    });

    test('a late save reply cannot replace the last known setting used when recovery fails', async () => {
        const { world, main, other, page } = await openOptions();
        const elsewhere = world.openOptionsPage(other.id);
        await settle();
        const saving = world.hold('options.storage.local.set');
        page.toggle(CURRENT_WINDOW);
        await saving.called;
        elsewhere.toggle(CURRENT_WINDOW);
        await saving.release();

        world.fail('options.storage.local.set', 'Storage is broken.');
        world.fail('options.storage.local.get', 'Storage is broken.');
        page.toggle(CURRENT_WINDOW);
        await settle();

        assert.equal(page.element(CURRENT_WINDOW).checked, false);
        await assertCopyMatchesCheckbox(world, page, main);
    });

    test('a setting that could not be saved or read again shows what this page knew last', async () => {
        const { world, page } = await openOptions((browser) => {
            browser.storage.copyOnlyCurrentWindow = true;
        });
        world.fail('options.storage.local.set', 'Storage is broken.');
        world.fail('options.storage.local.get', 'Storage is broken.');

        page.toggle(CURRENT_WINDOW);
        await settle();

        assert.equal(page.element(CURRENT_WINDOW).checked, true);
        assert.equal(page.element('status').hidden, false);
    });

    test('settings that could not be loaded stay disabled, and the page says why', async () => {
        const { page } = await openOptions((world) => {
            world.fail('options.storage.local.get', 'Storage is corrupt.');
        });

        assert.equal(page.element('status').hidden, false);
        assert.equal(page.element('status').textContent,
            "Tabbard could not load its settings, so they can't be changed now. Close this page and open it again. (Storage is corrupt.)");
        assert.throws(() => page.toggle(CURRENT_WINDOW), /is disabled/);
    });

    test('a problem that could not be dismissed stays, and the page says so', async () => {
        const { world, page } = await openOptions((browser) => {
            browser.storage.lastError = FAILURE;
        });
        world.fail('options.storage.local.remove', 'The disk is read-only.');

        page.click('problem-dismiss');
        await settle();
        assert.equal(page.element('problem').hidden, false);
        assert.equal(page.element('status').textContent, 'Tabbard could not dismiss the problem. Try again. (The disk is read-only.)');
        assert.deepEqual(world.storage.lastError, FAILURE);

        page.click('problem-dismiss');
        await settle();
        assert.equal(page.element('problem').hidden, true);
        assert.equal(page.element('status').hidden, true);
        assert.equal(world.storage.lastError, undefined);
    });
});

describe('The report link (findings 3 and 12)', () => {
    const DETAILS = [
        'Tabbard: 3.0.0',
        'Browser: Chromium 162.0.8229.0',
        'OS: win x86-64',
        'Background: service worker',
        'Time: 2026-12-20T10:00:00.000Z',
        '',
        'Every clipboard method failed.',
        '- helper-tab: Tabs are broken.'
    ].join('\n');

    const openWithFailure = (message) => openOptions((world) => {
        world.storage.lastError = { ...FAILURE, message };
    });

    test('opening it sends the title and the displayed details to GitHub, and nothing else', async () => {
        const { page } = await openWithFailure(FAILURE.message);
        const url = new URL(page.element('problem-report').href);

        assert.equal(page.element('problem-details').textContent, DETAILS);
        assert.equal(url.origin + url.pathname, 'https://github.com/0xfeeddeadbeef/Tabbard/issues/new');
        assert.equal(url.hash, '');
        assert.deepEqual([...url.searchParams.keys()], ['title', 'body']);
        assert.equal(url.searchParams.get('title'), 'Copying failed: Every clipboard method failed.');
        assert.equal(url.searchParams.get('body'), [
            '### What happened?',
            '',
            '<!-- For example: I clicked the Tabbard toolbar button and nothing was copied. -->',
            '',
            '### Details from Tabbard',
            '',
            '```text',
            DETAILS,
            '```'
        ].join('\n'));
    });

    test('the options page and the README name the same moment at which the details are sent', () => {
        const read = (name) => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8').replace(/\s+/g, ' ');
        for (const name of ['options.html', 'README.md']) {
            const text = read(name);
            assert.match(text, /Opening (the report|that) link sends/, name);
            assert.match(text, /published only if you submit it/, name);
            assert.doesNotMatch(text, /Nothing is sent/, name);
        }
    });

    for (const [name, filler] of [
        ['letters', 'a'],
        ['spaces', ' '],
        ['reserved characters', '#'],
        ['percent signs', '%'],
        ['line breaks', '\n'],
        ['accented letters', 'é'],
        ['characters outside the basic plane', '😀']
    ]) {
        test(`a long message of ${name} is shortened until the whole address fits`, async () => {
            const message = `Start ${filler.repeat(6000)}`;
            const { page } = await openWithFailure(message);
            const { href } = page.element('problem-report');
            const url = new URL(href);
            const body = url.searchParams.get('body');

            assert.ok(href.length <= MAX_REPORT_URL_LENGTH, `The address has ${href.length} characters.`);
            assert.ok(href.length > MAX_REPORT_URL_LENGTH - 12, `Only ${href.length} characters are used.`);
            assert.ok(body.endsWith(`${SHORTENED_MARK}\n\`\`\``), 'The body does not say that it was shortened.');
            assert.ok(body.isWellFormed() && !body.includes('\uFFFD'), 'A character was cut in half.');
            assert.ok(Array.from(url.searchParams.get('title')).length <= 120);
            assert.ok(url.searchParams.get('title').isWellFormed());
            assert.ok(page.element('problem-details').textContent.endsWith(message), 'The page itself shows everything.');
        });
    }

    test('a message that fits is not shortened', async () => {
        const { page } = await openWithFailure(FAILURE.message);

        assert.ok(!page.element('problem-report').href.includes(encodeURIComponent('Shortened')));
    });
});
