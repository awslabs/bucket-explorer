// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Phase 0 self-test: proves the harness can load the real app modules under
// Node and make them work with the "fake AWS SDK". If this fails, every
// later phase is ambiguous - so we better get this phase right

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAwsSdk } from './helpers/fake-aws-sdk.mjs';
import { installBrowserEnv, freshImport } from './helpers/browser-env.mjs';

test('harness: s3-service imports under Node with the fake SDK injected', async () => {
    const fake = createFakeAwsSdk();
    const env = installBrowserEnv({ sdk: fake.sdk });
    try {
        const svc = await freshImport('s3-service.js');
        // Pure helper: no globals involved, proves the module evaluated.
        assert.equal(svc.isfolder('a/b/'), true);
        assert.equal(svc.isfolder('a/b.txt'), false);
        assert.equal(typeof svc.listObjectsPage, 'function');
    } finally {
        env.uninstall();
    }
});

test('harness: fake SDK records commands and returns scripted responses', async () => {
    const fake = createFakeAwsSdk();
    const env = installBrowserEnv({ sdk: fake.sdk });
    try {
        const svc = await freshImport('s3-service.js');
        svc.awsState.update({
            region: 'eu-central-1',
            credentials: { accessKeyId: 'AKIA_TEST', secretAccessKey: 'secret' },
        });

        fake.on('ListObjectsCommand', { Contents: [{ Key: 'a.txt', Size: 1 }], IsTruncated: false });

        const page = await svc.listObjectsPage({ Bucket: 'b', Prefix: '', Delimiter: '/' });

        assert.equal(page.Contents.length, 1);
        assert.equal(fake.callsOf('ListObjectsCommand').length, 1);
        assert.deepEqual(fake.inputsOf('ListObjectsCommand')[0], {
            Bucket: 'b',
            Prefix: '',
            Delimiter: '/',
            Marker: undefined,
        });
        // Client construction config is captured (Phase 3 asserts on this).
        assert.equal(fake.clientConfigs.s3.at(-1).region, 'eu-central-1');
    } finally {
        env.uninstall();
    }
});

test('harness: scripted errors reject, so retry paths are testable', async () => {
    const fake = createFakeAwsSdk();
    const env = installBrowserEnv({ sdk: fake.sdk });
    try {
        const svc = await freshImport('s3-service.js');
        const denied = new Error('Access Denied');
        denied.name = 'AccessDenied';
        fake.on('ListObjectsCommand', denied);

        await assert.rejects(
            () => svc.listObjectsPage({ Bucket: 'b' }),
            (err) => err.name === 'AccessDenied',
        );
    } finally {
        env.uninstall();
    }
});

test('harness: store imports with vue reactive and does not leave a live interval', async () => {
    const fake = createFakeAwsSdk();
    const env = installBrowserEnv({ sdk: fake.sdk, config: null });
    try {
        const store = await freshImport('store.js');
        assert.equal(typeof store.state, 'object');
        assert.equal(store.state.settings.auth, 'auth');
        // role-selection defaults to off, i.e. behaviour is unchanged by default.
        assert.equal(store.state.settings.roleSelection, false);
        assert.equal(typeof store.selectRole, 'function');
    } finally {
        env.uninstall();
    }
});

test('harness: freshImport isolates module-level state between imports', async () => {
    const fake = createFakeAwsSdk();
    const env = installBrowserEnv({ sdk: fake.sdk });
    try {
        const a = await freshImport('s3-service.js');
        a.awsState.update({ region: 'us-west-2', credentials: null });
        assert.equal(a.awsState.getRegion(), 'us-west-2');

        const b = await freshImport('s3-service.js');
        // A fresh instance must not inherit the previous module's region.
        assert.equal(b.awsState.getRegion(), 'us-east-1');
        assert.notEqual(a.awsState, b.awsState);
    } finally {
        env.uninstall();
    }
});

test('harness: sessionStorage fake records writes and can simulate failure', async () => {
    const env = installBrowserEnv({});
    try {
        globalThis.sessionStorage.setItem('k', 'v');
        assert.equal(globalThis.sessionStorage.getItem('k'), 'v');
        assert.equal(env.sessionStorage.__map.get('k'), 'v');

        env.sessionStorage.failOnSet = true;
        assert.throws(() => globalThis.sessionStorage.setItem('x', 'y'));

        env.sessionStorage.failOnSet = false;
        globalThis.sessionStorage.removeItem('k');
        assert.equal(globalThis.sessionStorage.getItem('k'), null);
    } finally {
        env.uninstall();
    }
});

test('harness: config.json fetch is stubbed (present and absent)', async () => {
    const env = installBrowserEnv({ config: { idp: {}, aws: {} } });
    try {
        const ok = await fetch('config.json', { cache: 'no-store' });
        assert.equal(ok.ok, true);
        assert.deepEqual(await ok.json(), { idp: {}, aws: {} });

        env.setConfig(null);
        const missing = await fetch('config.json');
        assert.equal(missing.ok, false);
        assert.equal(missing.status, 404);
        assert.equal(env.fetchCalls.length, 2);
    } finally {
        env.uninstall();
    }
});

test('harness: fastTimers makes backoff sleeps instant', async () => {
    const env = installBrowserEnv({});
    try {
        env.fastTimers();
        const start = Date.now();
        await new Promise((resolve) => { setTimeout(resolve, 5000); });
        assert.ok(Date.now() - start < 1000, 'a 5s sleep should not actually wait');
    } finally {
        env.uninstall();
    }
});

test('harness: uninstall removes the globals it installed', async () => {
    // Node 25+ ships a real sessionStorage global, so expect the pre-install state back.
    const hadStorage = Object.hasOwn(globalThis, 'sessionStorage');
    const storageBefore = globalThis.sessionStorage;
    const env = installBrowserEnv({});
    assert.equal(typeof globalThis.window, 'object');
    assert.equal(globalThis.sessionStorage, env.sessionStorage);
    env.uninstall();
    assert.equal(typeof globalThis.window, 'undefined');
    assert.equal(Object.hasOwn(globalThis, 'sessionStorage'), hadStorage);
    assert.equal(globalThis.sessionStorage, storageBefore);
    assert.notEqual(globalThis.sessionStorage, env.sessionStorage);
});

test('harness: window message events dispatch with an origin and can be removed', async () => {
    const env = installBrowserEnv({});
    try {
        const seen = [];
        const cb = (e) => seen.push([e.origin, e.data]);
        globalThis.window.addEventListener('message', cb);
        assert.equal(env.listenerCount('message'), 1);

        env.dispatchMessage({ hello: 1 });
        env.dispatchMessage({ hello: 2 }, 'https://foreign.example');
        assert.deepEqual(seen, [
            ['https://explorer.example', { hello: 1 }],
            ['https://foreign.example', { hello: 2 }],
        ]);

        globalThis.window.removeEventListener('message', cb);
        assert.equal(env.listenerCount('message'), 0);
        env.dispatchMessage({ hello: 3 });
        assert.equal(seen.length, 2, 'a removed listener must not fire');
    } finally {
        env.uninstall();
    }
});

test('harness: window.open records popups and can simulate a popup blocker', async () => {
    const env = installBrowserEnv({});
    try {
        const popup = globalThis.window.open('https://idp.example/authorize?x=1', 'aws-signin', 'width=520');
        assert.equal(env.openedWindows.length, 1);
        assert.equal(popup.url, 'https://idp.example/authorize?x=1');
        assert.equal(popup.name, 'aws-signin');
        assert.equal(popup.closed, false);
        popup.close();
        assert.equal(popup.closed, true);

        env.popupBlocked = true;
        assert.equal(globalThis.window.open('https://idp.example/authorize'), null);
        assert.equal(env.openedWindows.length, 1, 'a blocked popup is not recorded');
    } finally {
        env.uninstall();
    }
});

test('harness: uninstall clears timers armed while the env was installed', async () => {
    const env = installBrowserEnv({});
    let fired = false;
    setTimeout(() => { fired = true; }, 5);
    env.uninstall();
    // Wait past the timer's due time on the restored real setTimeout: a
    // cleared timer must never fire (this is what stops an abandoned OIDC
    // watchdog from keeping the process alive).
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(fired, false);
});

test('harness: uninstall closes BroadcastChannels opened while installed', async () => {
    const env = installBrowserEnv({});
    const channel = new BroadcastChannel('harness-cleanup-check');
    env.uninstall();
    // Posting on a closed channel throws; if this does not throw, the channel
    // was left open and would ref the event loop.
    assert.throws(() => channel.postMessage('x'));
});
