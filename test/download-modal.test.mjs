// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// The download modal's File System Access phase (app/components/DownloadModal.js).
//
// The service layer decides what a key may do to the granted directory (see
// the openWritableForKey tests in s3-service.test.mjs); this pins that the
// modal actually routes through it with fail-closed defaults, and turns each
// refusal into a visible row outcome instead of a silent write.
//
// Same technique as object-table.test.mjs: no Vue, Options-API methods and
// computed getters run against a fake `this`; the component, store and service
// are imported WITHOUT freshImport so they share one `state` and one fake SDK.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAwsSdk } from './helpers/fake-aws-sdk.mjs';
import { installBrowserEnv, appUrl } from './helpers/browser-env.mjs';

const fake = createFakeAwsSdk();
const env = installBrowserEnv({ sdk: fake.sdk, fileSystemAccess: true });
const { state } = await import(appUrl('store.js'));
const svc = await import(appUrl('s3-service.js'));
const { default: DownloadModal } = await import(appUrl('components/DownloadModal.js'));

test.after(() => env.uninstall());

// A component instance stand-in: data() defaults, methods, and computed
// properties exposed as getters so the template-facing values are live.
function mountModal(overrides = {}) {
    const vm = { ...DownloadModal.data(), ...DownloadModal.methods, state, ...overrides };
    for (const [name, fn] of Object.entries(DownloadModal.computed)) {
        Object.defineProperty(vm, name, { get: () => fn.call(vm), enumerable: true });
    }
    return vm;
}

function row(key) {
    return { fullkey: key, size: 3, sizeText: '3 B', percent: 0, status: '', message: '' };
}

// Minimal directory tree: getFileHandle without create resolves only for
// pre-existing names; createWritable hands back a real WritableStream that
// records the bytes, so streamObjectToWritable can complete against it.
function fakeDirectory(existing = new Set()) {
    const written = {};
    const opened = [];
    const domError = (name) => Object.assign(new Error(name), { name });
    const dir = (path) => ({
        name: path || 'dest',
        async getDirectoryHandle(name) { return dir(`${path}${name}/`); },
        async getFileHandle(name, opts = {}) {
            const full = `${path}${name}`;
            if (!existing.has(full) && !opts.create) throw domError('NotFoundError');
            return {
                createWritable() {
                    opened.push(full);
                    return new WritableStream({
                        write(chunk) { written[full] = (written[full] || 0) + chunk.byteLength; },
                    });
                },
            };
        },
    });
    return { root: dir(''), written, opened };
}

function routeObject() {
    fake.presignUrl = () => 'https://presigned.invalid/object';
    env.route('https://presigned.invalid/object', () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: new ReadableStream({
            start(c) { c.enqueue(new Uint8Array([1, 2, 3])); c.close(); },
        }),
    }));
}

test('the File System Access options default to fail-closed', () => {
    const vm = mountModal();
    assert.equal(vm.replaceExisting, false);
    assert.equal(vm.includeHidden, false);
    assert.equal(vm.fsSupported, true);
});

// No browser can fetch a key with a dot segment (the URL is normalized before
// sending, so the signature no longer matches), so the flag applies on the
// native path too - where there is otherwise no validation at all and the user
// would land on a raw S3 error page.
test('dot-segment keys are flagged on both strategies, Chromium or not', () => {
    const fsVm = mountModal({ rows: [row('dl-test/a/../evil3.txt'), row('dl-test/assets/logo.png')] });
    assert.deepEqual(fsVm.skipReasons, ['UnrequestableKey', null]);
    assert.equal(fsVm.pendingLabel(0), 'Name cannot be downloaded in a browser - skipped');

    // Firefox/Safari: fsSupported false, so the hidden/exists policy does not
    // apply (the browser names the file), but this one still must.
    const nativeVm = mountModal({
        fsSupported: false,
        rows: [row('dl-test/a/../evil3.txt'), row('dl-test/.env'), row('dl-test/assets/logo.png')],
    });
    assert.deepEqual(nativeVm.skipReasons, ['UnrequestableKey', null, null]);
    assert.equal(nativeVm.writableCount, 2);
});

test('hidden and unsafe rows are flagged before the folder is picked, and the count follows includeHidden', () => {
    // 'CON' is a reserved device name: unsafe to WRITE, but a browser can
    // request it happily -- unlike a dot-segment key, which is covered by the
    // UnrequestableKey test above.
    const vm = mountModal({
        rows: [row('proj/README.md'), row('proj/.git/hooks/post-checkout'), row('proj/CON')],
    });
    assert.deepEqual(vm.skipReasons, [null, 'Hidden', 'UnsafeKey']);
    assert.equal(vm.writableCount, 1);
    assert.equal(vm.flaggedCount, 2);
    assert.equal(vm.pendingLabel(1), 'Hidden - skipped');
    assert.equal(vm.pendingLabel(2), 'Unsafe name - skipped');

    vm.includeHidden = true;
    assert.deepEqual(vm.skipReasons, [null, null, 'UnsafeKey'], 'opting in unlocks hidden, never unsafe');
    assert.equal(vm.writableCount, 2);
});

test('runFsPhase writes only the safe new file and reports each refusal on its row', async () => {
    fake.reset();
    routeObject();
    svc.awsState.update({
        region: 'eu-central-1',
        credentials: { accessKeyId: 'ASIADLTEST', secretAccessKey: 'dl-secret', sessionToken: 'dl-token' },
    });

    const vm = mountModal({
        rows: [
            row('proj/assets/logo.png'), // new -> written
            row('proj/package.json'), // exists locally -> skipped
            row('proj/.vscode/tasks.json'), // hidden -> skipped
            row('proj/../evil.txt'), // unsafe -> error
        ],
    });
    const { root, written, opened } = fakeDirectory(new Set(['proj/package.json']));

    await vm.runFsPhase('my-bucket', root);

    assert.deepEqual(opened, ['proj/assets/logo.png'], 'exactly one writable was opened');
    assert.deepEqual(written, { 'proj/assets/logo.png': 3 });
    assert.equal(fake.presignCalls.length, 1, 'refused rows never presign or fetch');
    assert.equal(fake.presignCalls[0].input.Key, 'proj/assets/logo.png');

    assert.deepEqual(vm.rows.map((r) => [r.status, r.message]), [
        ['done', ''],
        ['skipped', 'Exists - skipped'],
        ['skipped', 'Hidden - skipped'],
        ['error', 'Unsafe name - skipped'],
    ]);
    assert.equal(vm.savedCount, 1);
    assert.equal(vm.skippedCount, 2);
    assert.equal(vm.failedCount, 1);
    assert.equal(vm.rowClass(vm.rows[1]), 'bg-warning');
});

test('runFsPhase forwards the opt-ins so the same rows are written when the user asks for it', async () => {
    fake.reset();
    routeObject();

    const vm = mountModal({
        replaceExisting: true,
        includeHidden: true,
        rows: [row('proj/package.json'), row('proj/.vscode/tasks.json'), row('proj/../evil.txt')],
    });
    const { root, opened } = fakeDirectory(new Set(['proj/package.json']));

    await vm.runFsPhase('my-bucket', root);

    assert.deepEqual(opened, ['proj/package.json', 'proj/.vscode/tasks.json']);
    assert.deepEqual(vm.rows.map((r) => r.status), ['done', 'done', 'error'], 'unsafe stays refused');
});
