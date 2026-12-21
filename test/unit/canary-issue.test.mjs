// Tests for the script with which the Browser canary workflow finds its own issue.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findCanaryIssue } from '../../.github/scripts/find-canary-issue.mjs';

const SCRIPT = fileURLToPath(new URL('../../.github/scripts/find-canary-issue.mjs', import.meta.url));
const TITLE = 'Browser canary: Tabbard has problems in some browser versions';
const workflow = { login: 'app/github-actions', is_bot: true };
const person = { login: 'someone', is_bot: false, name: 'Someone' };

describe('The canary workflow only touches its own issue', () => {
    test('of two issues with the label, it finds the one that it opened', () => {
        const issues = [
            { number: 31, title: 'Copying fails in my browser', author: person },
            { number: 30, title: TITLE, author: workflow }
        ];

        assert.equal(findCanaryIssue(issues, TITLE), 30);
    });

    test("it finds nothing if the label is only on other people's issues", () => {
        const issues = [
            { number: 31, title: 'Copying fails in my browser', author: person },
            { number: 32, title: TITLE, author: person },
            { number: 33, title: TITLE, author: { login: 'app/dependabot', is_bot: true } },
            { number: 34, title: TITLE, author: { login: 'app/github-actions', is_bot: false } },
            { number: 35, title: TITLE }
        ];

        assert.equal(findCanaryIssue(issues, TITLE), undefined);
    });

    test('it leaves an issue alone that another workflow opened under another title', () => {
        assert.equal(findCanaryIssue([{ number: 40, title: 'Dependencies are out of date', author: workflow }], TITLE), undefined);
    });

    test('it finds nothing if there are no issues', () => {
        assert.equal(findCanaryIssue([], TITLE), undefined);
    });

    test('of several issues of its own, it finds the oldest', () => {
        const issues = [50, 45, 48].map((number) => ({ number, title: TITLE, author: workflow }));

        assert.equal(findCanaryIssue(issues, TITLE), 45);
    });
});

describe('The script reads the issues that gh prints', () => {
    const run = (input, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { input, encoding: 'utf8' });

    test('it prints the number of the issue', () => {
        const issues = [{ number: 31, title: TITLE, author: person }, { number: 30, title: TITLE, author: workflow }];
        const result = run(JSON.stringify(issues), TITLE);

        assert.deepEqual([result.status, result.stdout], [0, '30\n']);
    });

    test('it prints nothing if there is no such issue', () => {
        const result = run('[]', TITLE);

        assert.deepEqual([result.status, result.stdout], [0, '']);
    });

    test('it fails on input that is not a list of issues, so that no second issue is opened', () => {
        assert.notEqual(run('', TITLE).status, 0);
        assert.notEqual(run('{"message":"Bad credentials"}', TITLE).status, 0);
    });

    test('it fails without a title', () => {
        assert.equal(run('[]').status, 2);
    });
});
