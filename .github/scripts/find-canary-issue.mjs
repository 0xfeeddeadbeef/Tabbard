// Finds the issue that the Browser canary workflow opened, among the open issues that have
// its label. Anyone can put that label on an issue of their own, so the label alone is not
// enough: the workflow must only comment on, and close, an issue that it opened itself.
//
// Usage:
//   gh issue list --label browser-canary --state open --json number,title,author \
//     | node .github/scripts/find-canary-issue.mjs "<title of the canary issue>"
//
// Prints the number of the issue, or nothing if the workflow has no open issue.

import { pathToFileURL } from 'node:url';

// The account of GitHub Actions, as `gh` names it. Only a workflow's own token posts as it.
const AUTOMATION_AUTHOR = 'app/github-actions';

/**
 * @param {{number: number, title: string, author?: {login: string, is_bot?: boolean}}[]} issues
 *     Open issues with the canary label, as `gh issue list --json number,title,author` prints them.
 * @param {string} title - Title that the workflow gives its issue.
 * @returns {number | undefined} Number of the workflow's issue, the oldest if there are several.
 */
export function findCanaryIssue(issues, title) {
    return issues
        .filter((issue) => issue.title === title && issue.author?.is_bot === true && issue.author.login === AUTOMATION_AUTHOR)
        .map((issue) => issue.number)
        .sort((a, b) => a - b)[0];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const title = process.argv[2];
    if (!title) {
        console.error('Usage: gh issue list … --json number,title,author | node find-canary-issue.mjs "<title>"');
        process.exit(2);
    }
    let input = '';
    for await (const chunk of process.stdin.setEncoding('utf8')) {
        input += chunk;
    }
    // Input that is not a list of issues fails here, so that the workflow stops instead of
    // opening a second issue.
    const number = findCanaryIssue(JSON.parse(input), title);
    if (number !== undefined) {
        console.log(number);
    }
}
