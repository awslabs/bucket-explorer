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

// `localKey` is what gets written; it equals the key when browsing the bucket
// root, which is what most of these tests do. The relative-path tests below
// pass it explicitly.
function row(key, localKey = key) {
    return { fullkey: key, localKey, size: 3, sizeText: '3 B', percent: 0, status: '', message: '' };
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

// ---------------------------------------------------------------------------
// Local paths are relative to the folder being browsed.
//
// Downloading cat.png from inside photos/2026/ used to create
// <dest>/photos/2026/cat.png. The dialog now strips the browsed prefix: the
// S3 request still uses the full key, the local path is what is below the
// current folder, and every safety check runs on that local path, because
// that is what actually gets written.

function scriptListing(contents) {
    fake.queue('ListObjectsV2Command', [{ Contents: contents, IsTruncated: false }]);
}

test('prepare() captures the browsed prefix and derives each row\'s local path from it', async () => {
    fake.reset();
    state.view.bucket = 'my-bucket';
    state.view.prefix = 'photos/2026/';
    state.download.objects = [
        { key: 'photos/2026/cat.png', isFolder: false, size: 3 },
        { key: 'photos/2026/trip/', isFolder: true },
    ];
    scriptListing([
        { Key: 'photos/2026/trip/', Size: 0 }, // placeholder: skipped
        { Key: 'photos/2026/trip/day1.jpg', Size: 3 },
    ]);

    const vm = mountModal();
    await vm.prepare();

    assert.equal(vm.basePrefix, 'photos/2026/');
    assert.deepEqual(vm.rows.map((r) => [r.fullkey, r.localKey]), [
        ['photos/2026/cat.png', 'cat.png'],
        ['photos/2026/trip/day1.jpg', 'trip/day1.jpg'],
    ], 'structure below the current folder is kept, the part above it is not');

    // A navigation behind the open dialog must not move the files.
    state.view.prefix = 'elsewhere/';
    assert.equal(vm.basePrefix, 'photos/2026/');
    assert.equal(vm.rows[0].localKey, 'cat.png');
});

test('prepare() at the bucket root (no prefix) keeps the full key as the local path', async () => {
    fake.reset();
    state.view.bucket = 'my-bucket';
    state.view.prefix = '';
    state.download.objects = [{ key: 'photos/2026/cat.png', isFolder: false, size: 3 }];

    const vm = mountModal();
    await vm.prepare();

    assert.equal(vm.basePrefix, '');
    assert.deepEqual(vm.rows.map((r) => [r.fullkey, r.localKey]), [['photos/2026/cat.png', 'photos/2026/cat.png']]);
});

test('runFsPhase writes the local path and fetches the full key', async () => {
    fake.reset();
    routeObject();
    svc.awsState.update({
        region: 'eu-central-1',
        credentials: { accessKeyId: 'ASIADLTEST', secretAccessKey: 'dl-secret', sessionToken: 'dl-token' },
    });

    const vm = mountModal({
        basePrefix: 'photos/2026/',
        rows: [
            row('photos/2026/cat.png', 'cat.png'),
            row('photos/2026/trip/day1.jpg', 'trip/day1.jpg'),
        ],
    });
    const { root, written, opened } = fakeDirectory();

    await vm.runFsPhase('my-bucket', root);

    assert.deepEqual(opened, ['cat.png', 'trip/day1.jpg'], 'no photos/2026/ is created on disk');
    assert.deepEqual(written, { 'cat.png': 3, 'trip/day1.jpg': 3 });
    assert.deepEqual(
        fake.presignCalls.map((c) => c.input.Key).sort(),
        ['photos/2026/cat.png', 'photos/2026/trip/day1.jpg'],
        'S3 is still asked for the full keys',
    );
    assert.deepEqual(vm.rows.map((r) => r.status), ['done', 'done']);
});

test('the hidden/exists/unsafe checks apply to the local path, the request check to the full key', () => {
    // Browsing inside a hidden folder: its contents are not hidden *relative
    // to it*, so they are written. A dotfile below the current folder still is.
    const vm = mountModal({
        basePrefix: 'proj/.git/',
        rows: [
            row('proj/.git/config', 'config'), // written: not hidden relative to .git/
            row('proj/.git/hooks/.keep', 'hooks/.keep'), // still hidden below the current folder
            row('proj/.git/CON', 'CON'), // still an unsafe local name
            row('proj/.git/a/../x', 'a/../x'), // no browser can request this key at all
        ],
    });
    assert.deepEqual(vm.skipReasons, [null, 'Hidden', 'UnsafeKey', 'UnrequestableKey']);
    assert.equal(vm.writableCount, 1);
});

test('the "already exists" probe uses the local path too', async () => {
    fake.reset();
    routeObject();

    const vm = mountModal({
        basePrefix: 'photos/2026/',
        rows: [row('photos/2026/cat.png', 'cat.png'), row('photos/2026/dog.png', 'dog.png')],
    });
    // cat.png exists in the chosen folder; a stale photos/2026/cat.png there is irrelevant.
    const { root, opened } = fakeDirectory(new Set(['cat.png', 'photos/2026/dog.png']));

    await vm.runFsPhase('my-bucket', root);

    assert.deepEqual(opened, ['dog.png']);
    assert.deepEqual(vm.rows.map((r) => [r.status, r.message]), [
        ['skipped', 'Exists - skipped'],
        ['done', ''],
    ]);
});

test('the native path names the file from the local path and still requests the full key', async () => {
    fake.reset();
    fake.presignUrl = () => 'https://presigned.invalid/native';

    const vm = mountModal({
        fsSupported: false,
        basePrefix: 'photos/2026/',
        rows: [row('photos/2026/trip/day1.jpg', 'trip/day1.jpg')],
    });
    // Skip the inter-download pause.
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn) => realSetTimeout(fn, 0);
    try {
        await vm.runNativePhase('my-bucket');
    } finally {
        globalThis.setTimeout = realSetTimeout;
    }

    assert.equal(fake.presignCalls.length, 1);
    assert.equal(fake.presignCalls[0].input.Key, 'photos/2026/trip/day1.jpg');
    assert.equal(fake.presignCalls[0].input.ResponseContentDisposition, 'attachment; filename="trip_day1.jpg"');
    const anchor = env.document.__created.at(-1);
    assert.equal(anchor.download, 'trip_day1.jpg', 'not photos_2026_trip_day1.jpg');
    assert.deepEqual([vm.rows[0].status, vm.rows[0].message], ['native', 'Sent to browser']);
});

// The message is the bar's text; a bar as wide as the progress cuts it to a few letters at 0%.
test('every finished row fills the progress track, a running one shows its percentage', () => {
    const vm = mountModal();
    const failed = (name, percent = 0) => {
        const r = { ...row('k'), percent };
        vm.markRowError(r, Object.assign(new Error(name), { name }));
        return r;
    };
    const rows = [
        failed('Hidden'),
        failed('Exists'),
        failed('UnsafeKey'),
        failed('UnrequestableKey'),
        failed('TypeMismatchError'),
        failed('ExpiredPresign'),
        failed('AccessDenied'),
        failed('NetworkError'),
        failed('NetworkError', 70),
        failed('AbortError'),
        failed('AbortError', 40),
        { ...row('k'), percent: 100, status: 'native', message: 'Sent to browser' },
        { ...row('k'), percent: 100, status: 'done' },
        row('k'),
        { ...row('k'), percent: 45 },
    ];
    assert.deepEqual(rows.map((r) => [r.status, r.message, r.percent, vm.barWidth(r)]), [
        ['skipped', 'Hidden - skipped', 0, 100],
        ['skipped', 'Exists - skipped', 0, 100],
        ['error', 'Unsafe name - skipped', 0, 100],
        ['error', 'Name cannot be downloaded in a browser - skipped', 0, 100],
        ['error', 'Name clashes with a local folder/file - skipped', 0, 100],
        ['error', 'Download link expired - retry (check the system clock)', 0, 100],
        ['error', 'Access Denied', 0, 100],
        ['error', 'Failed: NetworkError', 0, 100],
        ['error', 'Failed: NetworkError', 70, 100],
        ['cancelled', 'Cancelled', 0, 100],
        ['cancelled', 'Cancelled', 40, 100],
        ['native', 'Sent to browser', 100, 100],
        ['done', '', 100, 100],
        ['', '', 0, 0],
        ['', '', 45, 45],
    ], 'percent keeps its real value; only the bar width changes');
});
