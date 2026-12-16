// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// The upload modal's copy-URL controls and progress bars (app/components/UploadModal.js).
//
// Fake-`this` technique as in download-modal.test.mjs. The fake clipboard goes
// in via Object.defineProperty because Node's global navigator is getter-only.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAwsSdk } from './helpers/fake-aws-sdk.mjs';
import { installBrowserEnv, appUrl } from './helpers/browser-env.mjs';

const fake = createFakeAwsSdk();
const env = installBrowserEnv({ sdk: fake.sdk });
const { state } = await import(appUrl('store.js'));
const svc = await import(appUrl('s3-service.js'));
const { s3Uri } = svc;
const { default: UploadModal } = await import(appUrl('components/UploadModal.js'));

svc.awsState.update({ region: 'us-east-1' });
state.view.bucket = 'my-bucket';
state.view.prefix = 'up/';

const navDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
function installClipboard(clipboard) {
    Object.defineProperty(globalThis, 'navigator', { value: { clipboard }, configurable: true });
}
function restoreNavigator() {
    if (navDescriptor) Object.defineProperty(globalThis, 'navigator', navDescriptor);
    else delete globalThis.navigator;
}

test.after(() => { restoreNavigator(); env.uninstall(); });

function recordingClipboard() {
    const texts = [];
    return { texts, writeText(t) { texts.push(t); return Promise.resolve(); } };
}
function rejectingClipboard() {
    return { writeText() { return Promise.reject(new Error('clipboard denied')); } };
}

function mountModal(overrides = {}) {
    const vm = { ...UploadModal.data(), ...UploadModal.methods, state, ...overrides };
    for (const [name, fn] of Object.entries(UploadModal.computed)) {
        Object.defineProperty(vm, name, { get: () => fn.call(vm), enumerable: true });
    }
    return vm;
}

// A row as it stands after an upload attempt. key is what onUpload stored:
// (prefix || '') + fullPath.
function row(fullPath, status = 'done') {
    return {
        file: { fullPath, name: fullPath.split('/').pop(), type: 'text/plain' },
        name: fullPath,
        key: `up/${fullPath}`,
        status,
        copyState: '',
        copyMsg: '',
    };
}

test('per-row copy writes that object\'s URL and flashes the tick synchronously', async () => {
    const clipboard = recordingClipboard();
    installClipboard(clipboard);
    try {
        const vm = mountModal({ rows: [row('report.txt'), row('bad.txt', 'error')] });
        await vm.copyRowUrl(vm.rows[0]);
        assert.deepEqual(clipboard.texts, ['https://my-bucket.s3.us-east-1.amazonaws.com/up/report.txt']);
        assert.equal(vm.rows[0].copyState, 'ok');
        assert.equal(vm.rowCopyIcon(vm.rows[0]), 'fa-check text-success');
    } finally { restoreNavigator(); }
});

test('bulk copy writes N URLs in table order and excludes non-done rows', async () => {
    const clipboard = recordingClipboard();
    installClipboard(clipboard);
    try {
        const vm = mountModal({
            completed: true,
            rows: [row('a.txt'), row('skip.txt', 'error'), row('b.txt'), row('c.txt', 'cancelled')],
        });
        assert.equal(vm.doneRows.length, 2);
        await vm.copyAllUrls();
        assert.deepEqual(clipboard.texts, [
            [
                'https://my-bucket.s3.us-east-1.amazonaws.com/up/a.txt',
                'https://my-bucket.s3.us-east-1.amazonaws.com/up/b.txt',
            ].join('\n'),
        ]);
        assert.equal(vm.allCopied, true);
    } finally { restoreNavigator(); }
});

test('folder URIs cover only done foldered rows, distinct top folders, with the prefix', async () => {
    const clipboard = recordingClipboard();
    installClipboard(clipboard);
    try {
        const vm = mountModal({
            completed: true,
            rows: [
                row('docs/intro.md'),
                row('docs/ref/api.md'),
                row('flat.txt'), // flat done row: no folder URI
                row('imgs/logo.png'),
                row('skipped/thing.txt', 'error'), // not done: ignored
            ],
        });
        assert.deepEqual(vm.folderNames, ['docs', 'imgs']);
        await vm.copyFolderUris();
        assert.deepEqual(clipboard.texts, [
            [s3Uri('my-bucket', 'up/docs/'), s3Uri('my-bucket', 'up/imgs/')].join('\n'),
        ]);
        assert.equal(vm.foldersCopied, true);
    } finally { restoreNavigator(); }
});

test('a flat batch produces no folder button', () => {
    const clipboard = recordingClipboard();
    installClipboard(clipboard);
    try {
        const vm = mountModal({ completed: true, rows: [row('a.txt'), row('b.txt')] });
        assert.equal(vm.folderNames.length, 0);
        assert.equal(vm.doneRows.length, 2);
    } finally { restoreNavigator(); }
});

test('without a clipboard the controls report unavailable', () => {
    // No injection: navigator.clipboard is undefined in Node.
    const vm = mountModal({ completed: true, rows: [row('a.txt')] });
    assert.equal(vm.clipboardAvailable, false);
    assert.equal(vm.rowCopyTitle(vm.rows[0]), 'Copying needs HTTPS');
});

test('a writeText rejection flips the row to a warning and throws nothing', async () => {
    installClipboard(rejectingClipboard());
    try {
        const vm = mountModal({ rows: [row('a.txt')] });
        await vm.copyRowUrl(vm.rows[0]); // must not throw
        assert.equal(vm.rows[0].copyState, 'err');
        assert.equal(vm.rowCopyIcon(vm.rows[0]), 'fa-exclamation-triangle text-warning');
        assert.equal(vm.rowCopyTitle(vm.rows[0]), 'clipboard denied');
    } finally { restoreNavigator(); }
});

test('the feedback flag is set after the click and cleared when the timer fires', async () => {
    installClipboard(recordingClipboard());
    const realSetTimeout = globalThis.setTimeout;
    let captured;
    globalThis.setTimeout = (fn) => { captured = fn; return 0; };
    try {
        const vm = mountModal({ rows: [row('a.txt')] });
        await vm.copyRowUrl(vm.rows[0]);
        assert.equal(vm.rows[0].copyState, 'ok');
        captured(); // fire the 1500 ms revert without waiting
        assert.equal(vm.rows[0].copyState, '');
    } finally {
        globalThis.setTimeout = realSetTimeout;
        restoreNavigator();
    }
});

// The message is the bar's text; a bar as wide as the progress cuts "Access Denied" at 0% to "Acce".
test('a finished row fills the progress track, a running one shows its percentage', async () => {
    fake.reset();
    const awsError = (name) => Object.assign(new Error(name), { name });
    state.upload.files = ['denied.txt', 'broken.txt', 'stopped.txt', 'half.txt', 'ok.txt', 'busy.txt']
        .map((name) => ({ name, type: 'text/plain', size: 3 }));
    const vm = mountModal();
    vm.buildRows();
    const run = vm.onUpload();
    const [denied, broken, stopped, half, ok, busy] = fake.uploads;

    half.emitProgress(60, 100);
    busy.emitProgress(30, 100);
    assert.deepEqual(vm.rows.map((r) => vm.barWidth(r)), [0, 0, 0, 60, 0, 30]);

    denied.fail(awsError('AccessDenied'));
    broken.fail(awsError('SlowDown'));
    stopped.abort();
    half.abort();
    ok.finish();
    await new Promise((r) => { setImmediate(r); });

    assert.deepEqual(vm.rows.map((r) => [r.status, r.message, r.percent, vm.barWidth(r)]), [
        ['error', 'Access Denied', 0, 100],
        ['error', 'Failed: SlowDown', 0, 100],
        ['cancelled', 'Cancelled', 0, 100],
        ['cancelled', 'Cancelled', 60, 100],
        ['done', '', 100, 100],
        ['', '', 30, 30],
    ], 'percent keeps its real value; only the bar width changes');

    busy.finish();
    await run;
    assert.equal(vm.barWidth(vm.rows[5]), 100);
});
