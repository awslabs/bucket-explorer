// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// The "allow-access-keys" opt-in (app/store.js).
//
// Long-term IAM access keys are not the preferred way to authenticate, so the
// 'auth' method (access key + secret, optionally MFA) is hidden unless the
// deployment's config.json sets "allow-access-keys": true. These tests pin:
//
//   - loadOidcConfig() reads the flag whenever config.json is a plain object,
//     independently of the idp/aws (OIDC) block, and treats non-boolean values
//     as false;
//   - enforceAuthMethod() never leaves a hidden 'auth' selected: it falls back
//     to 'oidc' when OIDC is configured, otherwise 'temp';
//   - applySettings() refuses a hidden 'auth' as defense in depth, touching no
//     AWS client;
//   - signOut() and restoreSession() apply the same fallback;
//   - persist-session is honoured even without an idp block.
//
// Same harness as store-oidc.test.mjs: ONE fake SDK for the file, reset between
// tests, because s3-service.js destructures window.AwsSdk once per process.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAwsSdk } from './helpers/fake-aws-sdk.mjs';
import { installBrowserEnv, freshImport } from './helpers/browser-env.mjs';

const SESSION_KEY = 'bucket-explorer.session';
const ARN_READONLY = 'arn:aws:iam::111122223333:role/ExplorerReadOnly';

function idp(extra = {}) {
    return {
        authorizeUrl: 'https://idp.example/oauth2/authorize',
        tokenUrl: 'https://idp.example/oauth2/token',
        clientId: 'client-123',
        scope: 'openid',
        ...extra,
    };
}

// A valid OIDC config (idp + aws), with no access-key flag.
function oidcConfig(extra = {}) {
    return {
        idp: idp(),
        aws: { region: 'eu-central-1', roleArn: ARN_READONLY, durationSeconds: 3600 },
        ...extra,
    };
}

const fake = createFakeAwsSdk();

async function setupStore({ config } = {}) {
    fake.reset();
    fake.on('ListObjectsCommand', { Contents: [], CommonPrefixes: [], IsTruncated: false });
    const env = installBrowserEnv({ sdk: fake.sdk, config });
    const store = await freshImport('store.js');
    await store.loadOidcConfig();
    return { env, store };
}

// ---------------------------------------------------------------------------
// loadOidcConfig: reading the flag and the fallback it triggers
// ---------------------------------------------------------------------------

test('without config.json long-term keys are off and auth falls back to temp', async () => {
    const { env, store } = await setupStore({ config: null });
    try {
        assert.equal(store.state.settings.allowAccessKeys, false);
        assert.equal(store.state.settings.oidcEnabled, false);
        assert.equal(store.state.settings.auth, 'temp');
    } finally {
        env.uninstall();
    }
});

test('allow-access-keys true without an idp block keeps the access-key method', async () => {
    const { env, store } = await setupStore({ config: { 'allow-access-keys': true } });
    try {
        assert.equal(store.state.settings.allowAccessKeys, true);
        assert.equal(store.state.settings.oidcEnabled, false);
        assert.equal(store.state.settings.auth, 'auth');
    } finally {
        env.uninstall();
    }
});

test('an OIDC config with no access-key flag falls back to oidc, not temp', async () => {
    const { env, store } = await setupStore({ config: oidcConfig() });
    try {
        assert.equal(store.state.settings.allowAccessKeys, false);
        assert.equal(store.state.settings.oidcEnabled, true);
        assert.equal(store.state.settings.auth, 'oidc');
    } finally {
        env.uninstall();
    }
});

test('a non-boolean allow-access-keys value counts as false', async () => {
    for (const bad of ['true', 1, 'yes']) {
        const { env, store } = await setupStore({ config: { 'allow-access-keys': bad } });
        try {
            assert.equal(store.state.settings.allowAccessKeys, false, `value ${JSON.stringify(bad)} should be false`);
            assert.equal(store.state.settings.auth, 'temp');
        } finally {
            env.uninstall();
        }
    }
});

test('persist-session is honoured without an idp block (a temp session is persisted)', async () => {
    const { env, store } = await setupStore({ config: { 'persist-session': true } });
    try {
        assert.equal(store.state.settings.oidcEnabled, false);
        assert.equal(store.state.settings.auth, 'temp', 'no idp -> temp is the fallback');

        const s = store.state.settings;
        s.auth = 'temp';
        s.region = 'eu-central-1';
        s.cred = { accessKeyId: 'ASIATEMPKEY', secretAccessKey: 'temp-secret', sessionToken: 'temp-token' };
        s.entered_bucket = 'my-bucket';

        await store.applySettings();

        const raw = env.sessionStorage.getItem(SESSION_KEY);
        assert.ok(raw, 'the temp session was persisted even without an idp block');
        assert.equal(JSON.parse(raw).cred.sessionToken, 'temp-token');
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// applySettings: defense-in-depth guard
// ---------------------------------------------------------------------------

test('applySettings refuses a hidden long-term access-key method and builds no AWS client', async () => {
    const { env, store } = await setupStore({ config: null });
    try {
        // Force the hidden method past the (absent) UI guard.
        const s = store.state.settings;
        s.auth = 'auth';
        s.region = 'eu-central-1';
        s.entered_bucket = 'my-bucket';
        s.cred = { accessKeyId: 'AKIAEXAMPLEKEYID0001', secretAccessKey: 'x'.repeat(40), sessionToken: '' };
        const s3ClientsBefore = fake.clientConfigs.s3.length;

        await assert.rejects(
            () => store.applySettings(),
            /access keys are disabled|allow-access-keys/,
        );

        assert.equal(fake.callsOf('ListObjectsCommand').length, 0, 'no listing was attempted');
        assert.equal(fake.callsOf('HeadBucketCommand').length, 0, 'no clock-skew HeadBucket was sent');
        assert.equal(fake.clientConfigs.s3.length, s3ClientsBefore, 'no S3 client was built');
        assert.equal(store.state.view.active, false);
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// signOut: the same fallback
// ---------------------------------------------------------------------------

test('signOut falls back off the hidden method when access keys are disabled', async () => {
    const { env, store } = await setupStore({ config: null }); // no oidc, flag off
    try {
        store.state.settings.auth = 'temp';
        store.signOut();
        assert.equal(store.state.settings.auth, 'temp', 'no oidc -> temp, never a hidden auth');
    } finally {
        env.uninstall();
    }
});

test('signOut keeps auth on the access-key method when the flag is on', async () => {
    const { env, store } = await setupStore({ config: { 'allow-access-keys': true } });
    try {
        assert.equal(store.state.settings.auth, 'auth', 'precondition: flag on keeps auth');
        store.signOut();
        assert.equal(store.state.settings.auth, 'auth');
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// restoreSession: a stored 'auth' session becomes temp (never oidc)
// ---------------------------------------------------------------------------

test('a restored access-key session becomes temp when long-term keys are disabled', async () => {
    const { env, store } = await setupStore({ config: { 'persist-session': true } });
    try {
        fake.on('ListObjectsCommand', { Contents: [{ Key: 'a.txt', Size: 1 }], CommonPrefixes: [], IsTruncated: false });
        const blob = {
            v: 1,
            region: 'eu-central-1',
            bucket: 'my-bucket',
            buckets: ['my-bucket'],
            auth: 'auth', // stored before the method was hidden
            delimiter: '/',
            prefix: '',
            cred: { accessKeyId: 'ASIASTOREDKEY', secretAccessKey: 'stored-secret', sessionToken: 'stored-token' },
            oidc: false,
            selectedArn: null,
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        };
        env.sessionStorage.__map.set(SESSION_KEY, JSON.stringify(blob));

        const restored = await store.restoreSession();

        assert.equal(restored, true, 'the session still restores');
        assert.equal(store.state.view.active, true);
        assert.equal(store.state.settings.auth, 'temp', 'a hidden auth becomes temp, never oidc');
        assert.equal(store.state.settings.cred.sessionToken, 'stored-token');
        assert.equal(store.state.view.objects.length, 1);
    } finally {
        env.uninstall();
    }
});
