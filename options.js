/*
Copyright (c) 2017 George Chakhidze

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

'use strict';

// Chrome before 148 only exposes `chrome.*`; its Manifest V3 methods return promises too.
if (!globalThis.browser) {
    globalThis.browser = chrome;
}

// Keep in sync with DEFAULT_OPTIONS in background.js.
const DEFAULT_OPTIONS = { dontCopyTitles: false, copyOnlyCurrentWindow: false };
const REPORT_URL = 'https://github.com/0xfeeddeadbeef/Tabbard/issues/new';
// Longest address of a pre-filled issue. GitHub may answer a longer one with "414 URI Too
// Long". It doesn't say where its limit is, so this stays well below the 8 KB that web
// servers commonly accept.
const MAX_REPORT_URL_LENGTH = 6000;
const MAX_REPORT_TITLE_LENGTH = 120;
const SHORTENED_MARK = '\n[Shortened. The Tabbard options page shows the complete details.]';

const checkboxes = {
    dontCopyTitles: document.querySelector('#dontcopytitles'),
    copyOnlyCurrentWindow: document.querySelector('#copyonlycurrentwindow')
};

const statusEl = document.querySelector('#status');

const problem = {
    section: document.querySelector('#problem'),
    summary: document.querySelector('#problem-summary'),
    report: document.querySelector('#problem-report'),
    dismiss: document.querySelector('#problem-dismiss'),
    details: document.querySelector('#problem-details')
};

// What storage holds for each option, as far as this page knows.
const saved = { ...DEFAULT_OPTIONS };
// A change in another page can supersede an in-flight recovery read without a local edit.
const storageChanges = { dontCopyTitles: 0, copyOnlyCurrentWindow: 0 };
// Counts the user's changes to each option, so that a failed save knows whether a newer
// change has replaced it.
const edits = { dontCopyTitles: 0, copyOnlyCurrentWindow: 0 };

/**
 * Shows the saved options and the last copy failure, then lets the user change them. The
 * checkboxes are enabled only after loading, so that the loaded values can't overwrite a
 * quick first click.
 * @returns {Promise<void>}
 */
async function restoreOptions() {
    let stored;
    try {
        stored = await browser.storage.local.get({ ...DEFAULT_OPTIONS, lastError: null });
    } catch (error) {
        console.error(error);
        // The checkboxes stay disabled, because they would show settings that may not be in use.
        showStatus(`Tabbard could not load its settings, so they can't be changed now. Close this page and open it again. (${describe(error)})`);
        return;
    }

    for (const [key, checkbox] of Object.entries(checkboxes)) {
        saved[key] = Boolean(stored[key]);
        checkbox.checked = saved[key];
        checkbox.addEventListener('change', () => {
            saveOption(key, checkbox).catch(console.error);
        });
        checkbox.disabled = false;
    }

    showProblem(stored.lastError);
    problem.dismiss.addEventListener('click', async () => {
        try {
            const reply = await browser.runtime.sendMessage({ target: 'background', type: 'dismiss-copy-error', id: problem.id });
            if (!reply?.ok) {
                throw new Error(reply?.error ?? 'No reply from the background script.');
            }
            showStatus('');
        } catch (error) {
            console.error(error);
            showStatus(`Tabbard could not dismiss the problem. Try again. (${describe(error)})`);
        }
    });

    // Stay current when another options page changes a setting or a copy fails meanwhile.
    browser.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'local') {
            return;
        }
        for (const [key, checkbox] of Object.entries(checkboxes)) {
            if (key in changes) {
                storageChanges[key] += 1;
                saved[key] = Boolean(changes[key].newValue ?? DEFAULT_OPTIONS[key]);
                checkbox.checked = saved[key];
            }
        }
        if ('lastError' in changes) {
            showProblem(changes.lastError.newValue ?? null);
        }
    });
}

/**
 * Saves an option that the user changed. If that fails, the checkbox goes back to what
 * storage holds, which is what the next copy uses, and the page says so.
 * @param {string} key
 * @param {HTMLInputElement} checkbox
 * @returns {Promise<void>}
 */
async function saveOption(key, checkbox) {
    edits[key] += 1;
    const edit = edits[key];
    try {
        await browser.storage.local.set({ [key]: checkbox.checked });
    } catch (error) {
        console.error(error);
        if (edit !== edits[key]) {
            return; // The user has changed the option again, and that change decides now.
        }
        // Not simply the value from before the click: another options page may have changed it.
        const revision = storageChanges[key];
        const stored = await browser.storage.local.get({ [key]: DEFAULT_OPTIONS[key] }).catch((readError) => {
            console.error(readError);
        });
        if (edit !== edits[key]) {
            return;
        }
        if (stored && revision === storageChanges[key]) {
            saved[key] = Boolean(stored[key]);
        }
        checkbox.checked = saved[key];
        showStatus(`Tabbard could not save that setting. The checkbox shows the setting that is in use. (${describe(error)})`);
        return;
    }
    // Only storage.onChanged knows the order in which successful saves took effect.
    if (edit === edits[key]) {
        showStatus('');
    }
}

/**
 * Shows a message about a problem with the options themselves, or hides it.
 * @param {string} text - Empty to hide the message.
 */
function showStatus(text) {
    statusEl.textContent = text;
    statusEl.hidden = !text;
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function describe(error) {
    return typeof error?.message === 'string' ? error.message : String(error);
}

/**
 * Shows the recorded copy failure with a link to report it, or hides the section.
 * @param {object | null} lastError - Record saved by background.js.
 */
function showProblem(lastError) {
    problem.id = lastError?.id ?? null;
    problem.section.hidden = !lastError;
    if (!lastError) {
        return;
    }

    const time = new Date(lastError.time);
    const when = Number.isNaN(time.getTime()) ? 'Recently' : `On ${time.toLocaleString()}`;
    problem.summary.textContent = `${when}, Tabbard couldn't copy your tabs. Click the Tabbard toolbar button to try again. If copying keeps failing, please report it.`;

    const details = formatDetails(lastError);
    problem.details.textContent = details;
    problem.report.href = buildReportUrl(lastError, details);
}

/**
 * @param {object} lastError
 * @returns {string} Diagnostics as plain text.
 */
function formatDetails(lastError) {
    return [
        `Tabbard: ${lastError.extensionVersion}`,
        `Browser: ${lastError.browser}`,
        `OS: ${lastError.os}`,
        `Background: ${lastError.environment}`,
        `Time: ${lastError.time}`,
        '',
        String(lastError.message)
    ].join('\n');
}

/**
 * Builds the address of a new GitHub issue, pre-filled with the diagnostics. Opening it
 * sends everything in it to GitHub: the title, which is the first line of the error message,
 * and the body with `details`, shortened until the address fits MAX_REPORT_URL_LENGTH.
 * @param {object} lastError
 * @param {string} details
 * @returns {string}
 */
function buildReportUrl(lastError, details) {
    const firstLine = String(lastError.message).split('\n')[0];
    // By characters, so that a cut never leaves half of a surrogate pair behind.
    const title = Array.from(`Copying failed: ${firstLine}`).slice(0, MAX_REPORT_TITLE_LENGTH).join('');
    const characters = Array.from(details);

    const build = (count) => {
        const body = [
            '### What happened?',
            '',
            '<!-- For example: I clicked the Tabbard toolbar button and nothing was copied. -->',
            '',
            '### Details from Tabbard',
            '',
            '```text',
            count < characters.length ? characters.slice(0, count).join('') + SHORTENED_MARK : details,
            '```'
        ].join('\n');
        const url = new URL(REPORT_URL);
        url.searchParams.set('title', title);
        url.searchParams.set('body', body);
        return url.href;
    };

    // Encoding makes a character up to twelve times as long, so only the finished address
    // can be measured. It grows with every character, so a binary search finds the most that fit.
    let fitting = characters.length;
    if (build(fitting).length > MAX_REPORT_URL_LENGTH) {
        fitting = 0;
        let tooMany = characters.length;
        while (tooMany - fitting > 1) {
            const middle = Math.floor((fitting + tooMany) / 2);
            if (build(middle).length > MAX_REPORT_URL_LENGTH) {
                tooMany = middle;
            } else {
                fitting = middle;
            }
        }
    }
    return build(fitting);
}

restoreOptions().catch(console.error);
