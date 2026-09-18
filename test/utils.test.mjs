// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Phase 5: the pure helpers -- app/date-utils.js, app/file-utils.js and the
// path/size helpers in app/s3-service.js.
//
// These are the functions every table row and upload goes through, so their
// edge cases (empty input, invalid dates, future timestamps, trailing
// slashes, the Chrome readEntries batching quirk) matter more than their
// happy paths. No AWS is involved: date-utils and file-utils import nothing
// from the SDK, and only s3-service needs window.AwsSdk present at import.
//
// Real implementations in use: Intl.RelativeTimeFormat and Date are Node's,
// so the relative-time output is the genuine ICU-backed formatting.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAwsSdk } from './helpers/fake-aws-sdk.mjs';
import { installBrowserEnv, freshImport } from './helpers/browser-env.mjs';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// date-utils and file-utils touch no globals, but freshImport still needs the
// env for the module URL machinery; s3-service needs window.AwsSdk.
async function loadModule(relativePath) {
    const fake = createFakeAwsSdk();
    const env = installBrowserEnv({ sdk: fake.sdk });
    const mod = await freshImport(relativePath);
    return { mod, env };
}

const ago = (ms) => new Date(Date.now() - ms);

// ---------------------------------------------------------------------------
// date-utils: fromNow
// ---------------------------------------------------------------------------

test('fromNow picks the largest fitting unit', async () => {
    const { mod: d, env } = await loadModule('date-utils.js');
    try {
        // 72 hours must read as "3 days ago", not "72 hours ago".
        assert.equal(d.fromNow(ago(3 * DAY)), '3 days ago');
        assert.equal(d.fromNow(ago(45 * SECOND)), '45 seconds ago');
        assert.equal(d.fromNow(ago(5 * MINUTE)), '5 minutes ago');
        assert.equal(d.fromNow(ago(3 * HOUR)), '3 hours ago');
        assert.equal(d.fromNow(ago(14 * DAY)), '2 weeks ago');
        assert.equal(d.fromNow(ago(60 * DAY)), '2 months ago');
        assert.equal(d.fromNow(ago(400 * DAY)), 'last year');
    } finally {
        env.uninstall();
    }
});

test('fromNow uses "auto" numbering, so recent units read naturally', async () => {
    const { mod: d, env } = await loadModule('date-utils.js');
    try {
        // numeric: 'auto' gives "yesterday" rather than "1 day ago".
        assert.equal(d.fromNow(ago(DAY)), 'yesterday');
        assert.equal(d.fromNow(ago(7 * DAY)), 'last week');
        assert.equal(d.fromNow(ago(30 * DAY)), 'last month');
    } finally {
        env.uninstall();
    }
});

test('fromNow clamps future timestamps instead of saying "in 2 hours"', async () => {
    const { mod: d, env } = await loadModule('date-utils.js');
    try {
        // A clock-skewed LastModified must never render as a future date.
        assert.equal(d.fromNow(new Date(Date.now() + 2 * HOUR)), 'a few seconds ago');
        assert.equal(d.fromNow(new Date(Date.now() + 5 * DAY)), 'a few seconds ago');
    } finally {
        env.uninstall();
    }
});

test('fromNow returns an empty string for missing or invalid input', async () => {
    const { mod: d, env } = await loadModule('date-utils.js');
    try {
        // S3 rows can legitimately carry null lastModified (folders), and the
        // table must render blank rather than "Invalid Date".
        assert.equal(d.fromNow(null), '');
        assert.equal(d.fromNow(undefined), '');
        assert.equal(d.fromNow(''), '');
        assert.equal(d.fromNow('not a date'), '');
        assert.equal(d.fromNow(new Date('nonsense')), '');
    } finally {
        env.uninstall();
    }
});

test('fromNow accepts Date objects and parseable strings alike', async () => {
    const { mod: d, env } = await loadModule('date-utils.js');
    try {
        const iso = ago(2 * HOUR).toISOString();
        assert.equal(d.fromNow(iso), '2 hours ago');
        assert.equal(d.fromNow(new Date(iso)), '2 hours ago');
        // Sub-second differences collapse to the fixed phrase.
        assert.equal(d.fromNow(new Date()), 'a few seconds ago');
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// date-utils: formatTimestamp
// ---------------------------------------------------------------------------

test('formatTimestamp renders zero-padded local YYYY-MM-DD HH:mm:ss', async () => {
    const { mod: d, env } = await loadModule('date-utils.js');
    try {
        // Constructed in LOCAL time, since the output is local by design.
        const date = new Date(2026, 0, 5, 7, 8, 9); // 5 Jan 2026, 07:08:09
        assert.equal(d.formatTimestamp(date), '2026-01-05 07:08:09');

        const late = new Date(2026, 11, 31, 23, 59, 59);
        assert.equal(d.formatTimestamp(late), '2026-12-31 23:59:59');

        // Month is 1-based in the output (a classic off-by-one).
        assert.equal(d.formatTimestamp(new Date(2026, 8, 1, 0, 0, 0)), '2026-09-01 00:00:00');
    } finally {
        env.uninstall();
    }
});

test('formatTimestamp returns an empty string for missing or invalid input', async () => {
    const { mod: d, env } = await loadModule('date-utils.js');
    try {
        assert.equal(d.formatTimestamp(null), '');
        assert.equal(d.formatTimestamp(undefined), '');
        assert.equal(d.formatTimestamp(''), '');
        assert.equal(d.formatTimestamp('not a date'), '');
        assert.equal(d.formatTimestamp(new Date('nonsense')), '');
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// s3-service path + size helpers
// ---------------------------------------------------------------------------

test('bytesToSize scales units and handles zero', async () => {
    const { mod: svc, env } = await loadModule('s3-service.js');
    try {
        assert.equal(svc.bytesToSize(0), '0 Bytes');
        assert.equal(svc.bytesToSize(512), '512 Bytes');
        assert.equal(svc.bytesToSize(1024), '1 KB');
        assert.equal(svc.bytesToSize(1024 * 1024), '1 MB');
        assert.equal(svc.bytesToSize(1024 ** 3), '1 GB');
        assert.equal(svc.bytesToSize(1024 ** 4), '1 TB');
        // Rounded, not truncated.
        assert.equal(svc.bytesToSize(1536), '2 KB');
    } finally {
        env.uninstall();
    }
});

test('isfolder distinguishes prefixes from object keys', async () => {
    const { mod: svc, env } = await loadModule('s3-service.js');
    try {
        assert.equal(svc.isfolder('docs/'), true);
        assert.equal(svc.isfolder('docs/sub/'), true);
        assert.equal(svc.isfolder('docs/file.txt'), false);
        assert.equal(svc.isfolder('file.txt'), false);
        // This single check decides whether a delete expands a whole prefix.
        assert.equal(svc.isfolder(''), false);
    } finally {
        env.uninstall();
    }
});

test('fullpath2filename and fullpath2pathname split a key', async () => {
    const { mod: svc, env } = await loadModule('s3-service.js');
    try {
        assert.equal(svc.fullpath2filename('docs/sub/report.pdf'), 'report.pdf');
        assert.equal(svc.fullpath2filename('report.pdf'), 'report.pdf');
        assert.equal(svc.fullpath2filename('docs/sub/'), '');

        assert.equal(svc.fullpath2pathname('docs/sub/report.pdf'), 'docs/sub/');
        assert.equal(svc.fullpath2pathname('report.pdf'), '/', 'no slash -> root');
    } finally {
        env.uninstall();
    }
});

test('prefix2folder and prefix2parentfolder drive the breadcrumbs', async () => {
    const { mod: svc, env } = await loadModule('s3-service.js');
    try {
        // The display name of the current prefix: its last path segment.
        assert.equal(svc.prefix2folder('docs/'), 'docs/');
        assert.equal(svc.prefix2folder('docs/sub/'), 'sub/');
        assert.equal(svc.prefix2folder('a/b/c/'), 'c/');

        // Walking up: the last segment is removed.
        assert.equal(svc.prefix2parentfolder('docs/sub/'), 'docs/');
        assert.equal(svc.prefix2parentfolder('a/b/c/'), 'a/b/');
        assert.equal(svc.prefix2parentfolder('docs/'), '', 'one level up from the top is the root');
    } finally {
        env.uninstall();
    }
});

test('stripLeadTrailSlash normalizes user-entered prefixes', async () => {
    const { mod: svc, env } = await loadModule('s3-service.js');
    try {
        assert.equal(svc.stripLeadTrailSlash('/docs/sub/'), 'docs/sub');
        assert.equal(svc.stripLeadTrailSlash('docs/sub'), 'docs/sub');
        assert.equal(svc.stripLeadTrailSlash('///docs///'), 'docs');
        assert.equal(svc.stripLeadTrailSlash('/'), '');
        assert.equal(svc.stripLeadTrailSlash(''), '');
        // Interior slashes are preserved: only the ends are trimmed.
        assert.equal(svc.stripLeadTrailSlash('/a/b/c/'), 'a/b/c');
    } finally {
        env.uninstall();
    }
});

test('mapStorage labels the storage classes the table displays', async () => {
    const { mod: svc, env } = await loadModule('s3-service.js');
    try {
        assert.equal(svc.mapStorage.STANDARD, 'Standard');
        assert.equal(svc.mapStorage.STANDARD_IA, 'Standard IA');
        assert.equal(svc.mapStorage.ONEZONE_IA, 'One Zone-IA');
        assert.equal(svc.mapStorage.GLACIER, 'Glacier');
        assert.equal(svc.mapStorage.INTELLIGENT_TIERING, 'Intelligent Tiering');
        assert.equal(svc.mapStorage.DEEP_ARCHIVE, 'Deep Archive');
        assert.equal(svc.mapStorage.REDUCED_REDUNDANCY, 'Reduced Redundancy');
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// file-utils: drag/drop collection with directory expansion
// ---------------------------------------------------------------------------
//
// The FileSystem entry API these helpers walk is callback-based and
// browser-only, so the tests build it out of small stubs:
//   fileEntry(path)      -> { isFile: true, fullPath, file(cb) }
//   dirEntry(path, kids) -> { isDirectory: true, createReader() }
// createReader() returns a reader whose readEntries() yields the children in
// batches and then an empty array, exactly like the real API (Chrome caps a
// batch at 100 entries, which is why the helper must keep calling until empty).

function fileEntry(fullPath, { size = 1 } = {}) {
    return {
        isFile: true,
        isDirectory: false,
        fullPath,
        file(onSuccess) {
            // A File-like object; the code under test tags it with .fullPath.
            onSuccess({ name: fullPath.split('/').pop(), size });
        },
    };
}

function dirEntry(fullPath, children, { batchSize = 100 } = {}) {
    return {
        isFile: false,
        isDirectory: true,
        fullPath,
        createReader() {
            let index = 0;
            return {
                readEntries(onSuccess) {
                    const batch = children.slice(index, index + batchSize);
                    index += batch.length;
                    onSuccess(batch);
                },
            };
        },
    };
}

// A DataTransfer whose items expose webkitGetAsEntry (the Chromium path).
function dataTransferWithEntries(entries) {
    return {
        items: entries.map((entry) => ({ webkitGetAsEntry: () => entry })),
        files: [],
    };
}

test('a plain file drop returns the files with fullPath set', async () => {
    const { mod: fu, env } = await loadModule('file-utils.js');
    try {
        const files = await fu.getFilesFromDataTransfer(
            dataTransferWithEntries([fileEntry('/a.txt'), fileEntry('/b.txt')]),
        );

        assert.equal(files.length, 2);
        // The leading slash is stripped: fullPath becomes the S3 key suffix.
        assert.deepEqual(files.map((f) => f.fullPath), ['a.txt', 'b.txt']);
    } finally {
        env.uninstall();
    }
});

test('dropping a folder expands it recursively and preserves the relative paths', async () => {
    const { mod: fu, env } = await loadModule('file-utils.js');
    try {
        // docs/
        //   top.txt
        //   sub/
        //     deep.txt
        //     deeper/
        //       leaf.txt
        const tree = dirEntry('/docs', [
            fileEntry('/docs/top.txt'),
            dirEntry('/docs/sub', [
                fileEntry('/docs/sub/deep.txt'),
                dirEntry('/docs/sub/deeper', [fileEntry('/docs/sub/deeper/leaf.txt')]),
            ]),
        ]);

        const files = await fu.getFilesFromDataTransfer(dataTransferWithEntries([tree]));

        // The directory structure is what becomes the key prefix on upload.
        assert.deepEqual(files.map((f) => f.fullPath).sort(), [
            'docs/sub/deep.txt',
            'docs/sub/deeper/leaf.txt',
            'docs/top.txt',
        ]);
    } finally {
        env.uninstall();
    }
});

test('readEntries is called until it returns empty, so large directories are complete', async () => {
    const { mod: fu, env } = await loadModule('file-utils.js');
    try {
        // Chrome hands back at most 100 entries per readEntries() call; a
        // single call would silently truncate this directory to 100 files.
        const children = Array.from({ length: 250 }, (_, i) => fileEntry(`/big/f${i}.bin`));
        const files = await fu.getFilesFromDataTransfer(
            dataTransferWithEntries([dirEntry('/big', children, { batchSize: 100 })]),
        );

        assert.equal(files.length, 250, 'all three batches must be collected');
        assert.equal(files[0].fullPath, 'big/f0.bin');
        assert.equal(files.at(-1).fullPath, 'big/f249.bin');
    } finally {
        env.uninstall();
    }
});

test('an empty directory and a null entry are skipped without failing the drop', async () => {
    const { mod: fu, env } = await loadModule('file-utils.js');
    try {
        const dataTransfer = {
            items: [
                { webkitGetAsEntry: () => null }, // e.g. a dragged string/URL
                { webkitGetAsEntry: () => dirEntry('/empty', []) },
                { webkitGetAsEntry: () => fileEntry('/kept.txt') },
            ],
            files: [],
        };

        const files = await fu.getFilesFromDataTransfer(dataTransfer);

        assert.deepEqual(files.map((f) => f.fullPath), ['kept.txt']);
    } finally {
        env.uninstall();
    }
});

test('without the entry API the drop falls back to the flat files list', async () => {
    const { mod: fu, env } = await loadModule('file-utils.js');
    try {
        // A browser that exposes no webkitGetAsEntry/getAsEntry: no directory
        // expansion is possible, so the plain file list is used as-is.
        const plain = { name: 'flat.txt' };
        const files = await fu.getFilesFromDataTransfer({
            items: [{ kind: 'file' }],
            files: [plain],
        });

        assert.deepEqual(files, [plain]);
        assert.equal(files[0].fullPath, undefined, 'no fullPath tagging on this path');
    } finally {
        env.uninstall();
    }
});

test('a DataTransfer with no items yields no files', async () => {
    const { mod: fu, env } = await loadModule('file-utils.js');
    try {
        assert.deepEqual(await fu.getFilesFromDataTransfer({ items: [], files: [] }), []);
        assert.deepEqual(await fu.getFilesFromDataTransfer({ files: [] }), []);
    } finally {
        env.uninstall();
    }
});
