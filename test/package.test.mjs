// Builds the extension package like `npm run package` does and checks what is in it, so that
// a file that the extension needs, or a license that it must ship, can't go missing from a
// release without anyone noticing.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { inflateRawSync } from 'node:zlib';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const WEB_EXT = path.join(ROOT, 'node_modules', 'web-ext', 'bin', 'web-ext.js');
const source = (name) => readFile(path.join(ROOT, name));

/** @type {Map<string, Buffer>} Files of the package by name. */
let files;
let artifactsDir;

before(async () => {
    artifactsDir = await mkdtemp(path.join(tmpdir(), 'tabbard-package-'));
    // The command line reads the "webExt" settings of package.json, like `npm run package`.
    await promisify(execFile)(process.execPath, [WEB_EXT, 'build', '--artifacts-dir', artifactsDir], { cwd: ROOT });
    const [zip, ...others] = (await readdir(artifactsDir)).filter((name) => name.endsWith('.zip'));
    assert.ok(zip && others.length === 0, 'web-ext build did not make exactly one ZIP file.');
    files = unzip(await readFile(path.join(artifactsDir, zip)));
});

after(async () => {
    await rm(artifactsDir, { recursive: true, force: true });
});

test('the package has the files that the extension uses and its licenses, and nothing else', async () => {
    const manifest = JSON.parse(await source('manifest.json'));
    const pages = [manifest.options_ui.page, 'clipboard.html'];
    const scripts = [];
    for (const page of pages) {
        const html = (await source(page)).toString('utf8');
        scripts.push(...Array.from(html.matchAll(/<script[^>]*\bsrc="([^"]+)"/g), (match) => match[1]));
    }
    const expected = new Set([
        'manifest.json',
        'LICENSE',
        'THIRD-PARTY-NOTICES.txt',
        manifest.background.service_worker,
        ...manifest.background.scripts,
        ...Object.values(manifest.icons),
        ...Object.values(manifest.action.default_icon),
        ...pages,
        ...scripts
    ]);

    assert.deepEqual([...files.keys()].sort(), [...expected].sort());
});

test('every file of the package is the file of the same name in the repository', async () => {
    for (const [name, content] of files) {
        assert.ok(content.equals(await source(name)), `${name} differs from the file in the repository.`);
    }
});

test('the package has the license of each work that the extension contains', () => {
    const text = (name) => files.get(name).toString('utf8');

    assert.match(text('LICENSE'), /Permission is hereby granted, free of charge/);
    // background.js and clipboard.js derive from a sample under the Apache License 2.0,
    // which has to come with every copy.
    const notices = text('THIRD-PARTY-NOTICES.txt');
    assert.match(notices, /Copyright: 2023 Google LLC/);
    assert.match(notices, /Apache License\s+Version 2\.0, January 2004/);
    assert.match(notices, /TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION/);
    assert.match(notices, /END OF TERMS AND CONDITIONS/);
    for (const script of ['background.js', 'clipboard.js']) {
        assert.match(text(script), /Copyright 2023 Google LLC,\s+licensed under the Apache License, Version 2\.0/, script);
        assert.match(text(script), /This file has been changed from that sample\./, script);
    }
});

/**
 * Reads the files of a ZIP archive from its central directory.
 * @param {Buffer} zip
 * @returns {Map<string, Buffer>} Content by name, without the entries for folders.
 */
function unzip(zip) {
    const END_OF_DIRECTORY = 0x06054b50;
    const DIRECTORY_ENTRY = 0x02014b50;
    // The archive ends with a record of 22 bytes, which only a comment may follow.
    let end = zip.length - 22;
    while (end >= 0 && zip.readUInt32LE(end) !== END_OF_DIRECTORY) {
        end -= 1;
    }
    assert.ok(end >= 0, 'The package is not a ZIP archive.');

    const entries = new Map();
    let offset = zip.readUInt32LE(end + 16);
    for (let count = zip.readUInt16LE(end + 10); count > 0; count--) {
        assert.equal(zip.readUInt32LE(offset), DIRECTORY_ENTRY, 'The directory of the ZIP archive is damaged.');
        const method = zip.readUInt16LE(offset + 10);
        const compressedSize = zip.readUInt32LE(offset + 20);
        const nameLength = zip.readUInt16LE(offset + 28);
        const header = zip.readUInt32LE(offset + 42);
        const name = zip.toString('utf8', offset + 46, offset + 46 + nameLength);
        offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);

        if (!name.endsWith('/')) {
            // The file's own header repeats the name and may have extra fields of another length.
            const start = header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28);
            const data = zip.subarray(start, start + compressedSize);
            assert.ok(method === 0 || method === 8, `${name} is compressed with the unknown method ${method}.`);
            entries.set(name, method === 8 ? inflateRawSync(data) : data);
        }
    }
    return entries;
}
