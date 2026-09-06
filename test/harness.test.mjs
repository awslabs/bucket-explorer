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
    const env = installBrowserEnv({});
    assert.equal(typeof globalThis.window, 'object');
    env.uninstall();
    assert.equal(typeof globalThis.window, 'undefined');
    assert.equal(typeof globalThis.sessionStorage, 'undefined');
});
