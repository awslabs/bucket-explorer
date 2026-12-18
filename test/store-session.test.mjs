// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Phase 1: security of session persistence (app/store.js).
//
// Credential tsts:
//
//   1. Raw long-lived IAM keys are NEVER written to sessionStorage.
//   2. The OIDC id_token (and the Cognito IdentityId) are NEVER written to
//      sessionStorage -- they live in module memory for one page load only.
//   3. An expired persisted session is discarded without being used.
//   4. Credential errors on restore discard the session; AccessDenied (valid
//      credentials, insufficient permission) does NOT.
//   5. signOut() erases storage, the expiry, and the in-memory id_token.
//
// saveSession() / clearSession() / isAuthError() are module-private on purpose,
// so everything here is driven through the public API (loadOidcConfig,
// applySettings, signInWithOidc, restoreSession, selectRole, signOut) and
// asserted on observable state: sessionStorage contents and `state`.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAwsSdk } from './helpers/fake-aws-sdk.mjs';
import { installBrowserEnv, freshImport } from './helpers/browser-env.mjs';

// The storage contract, duplicated on purpose: if the key in store.js changes,
// these tests should fail loudly rather than silently stop asserting anything.
const SESSION_KEY = 'bucket-explorer.session';

const RAW_ACCESS_KEY = 'AKIAIOSFODNN7RAWKEY';
const RAW_SECRET = 'raw-long-lived-secret-must-never-be-stored';
const ID_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.id-token-must-never-be-stored.signature';
const IDENTITY_ID = 'eu-central-1:identity-must-never-be-stored';
const ARN_READONLY = 'arn:aws:iam::111122223333:role/ExplorerReadOnly';
const ARN_ADMIN = 'arn:aws:iam::111122223333:role/ExplorerAdmin';

const fake = createFakeAwsSdk();

function idpConfig() {
    return {
        authorizeUrl: 'https://idp.example/oauth2/authorize',
        tokenUrl: 'https://idp.example/oauth2/token',
        clientId: 'client-123',
        scope: 'openid',
    };
}

// config.json for the default single-role path. allow-access-keys is on so the
// IAM access-key tests below (auth === 'auth') pass the applySettings guard.
function singleRoleConfig({ persist = true } = {}) {
    return {
        idp: idpConfig(),
        aws: {
            region: 'eu-central-1',
            roleArn: ARN_READONLY,
            durationSeconds: 3600,
        },
        'allow-access-keys': true,
        'persist-session': persist,
    };
}

// config.json for the role-selection (Cognito Identity Pool) path.
function roleSelectionConfig({ persist = true } = {}) {
    return {
        idp: idpConfig(),
        aws: {
            region: 'eu-central-1',
            identityPoolRegion: 'eu-central-1',
            identityPoolId: 'eu-central-1:pool-abc',
            loginProviderKey: 'idp.example',
            durationSeconds: 3600,
        },
        'role-selection': true,
        'persist-session': persist,
    };
}

function oidcClientStub({ idToken = ID_TOKEN, claims } = {}) {
    return {
        signInPopup: async () => ({
            idToken: {
                raw: idToken,
                claims: claims ?? {
                    sub: 'user-1',
                    roles: JSON.stringify([
                        { role: 'ReadOnly', arn: ARN_READONLY },
                        { role: 'Admin', arn: ARN_ADMIN },
                    ]),
                    'cognito:preferred_role': ARN_ADMIN,
                },
            },
        }),
    };
}

// Install the environment and import a store with clean module-level state.
async function setupStore({ config, oidcClient } = {}) {
    fake.reset();
    // An empty bucket listing keeps refresh() on the success path unless a test
    // scripts an error explicitly.
    fake.on('ListObjectsCommand', { Contents: [], CommonPrefixes: [], IsTruncated: false });
    const env = installBrowserEnv({ sdk: fake.sdk, config, oidcClient });
    const store = await freshImport('store.js');
    await store.loadOidcConfig();
    return { env, store };
}

// Everything currently in sessionStorage, as one string, for substring checks.
function storageDump(env) {
    return JSON.stringify([...env.sessionStorage.__map.entries()]);
}

function storedSession(env) {
    const raw = env.sessionStorage.getItem(SESSION_KEY);
    return raw === null ? null : JSON.parse(raw);
}

// Fill in the Settings form as an IAM access-key login (no MFA, no session token).
function fillIamKeyForm(store, { bucket = 'my-bucket', region = 'eu-central-1' } = {}) {
    const s = store.state.settings;
    s.auth = 'auth';
    s.region = region;
    s.mfa = { use: 'no', code: '' };
    s.cred = { accessKeyId: RAW_ACCESS_KEY, secretAccessKey: RAW_SECRET, sessionToken: '' };
    s.entered_bucket = bucket;
}

function stsCredentials({ expiresInMs = 3600_000 } = {}) {
    return {
        Credentials: {
            AccessKeyId: 'ASIASTSTEMPKEY',
            SecretAccessKey: 'sts-temporary-secret',
            SessionToken: 'sts-session-token',
            Expiration: new Date(Date.now() + expiresInMs),
        },
    };
}

// A stored session blob shaped exactly like saveSession() writes it.
function seedStoredSession(env, overrides = {}) {
    const blob = {
        v: 1,
        region: 'eu-central-1',
        bucket: 'my-bucket',
        buckets: ['my-bucket'],
        auth: 'oidc',
        delimiter: '/',
        prefix: '',
        cred: {
            accessKeyId: 'ASIASTOREDKEY',
            secretAccessKey: 'stored-temporary-secret',
            sessionToken: 'stored-session-token',
        },
        oidc: true,
        selectedArn: null,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        ...overrides,
    };
    // Written straight into the map so seeding ignores failOnSet.
    env.sessionStorage.__map.set(SESSION_KEY, JSON.stringify(blob));
    return blob;
}

function awsError(name, message = name) {
    const err = new Error(message);
    err.name = name;
    return err;
}

// ---------------------------------------------------------------------------
// 1. Raw IAM keys are never persisted
// ---------------------------------------------------------------------------

test('raw IAM keys are not persisted when the STS exchange fails', async () => {
    const { env, store } = await setupStore({ config: singleRoleConfig() });
    try {
        // GetSessionToken denied -> applySettings keeps the raw keys for the
        // live session. They must not reach storage.
        fake.on('GetSessionTokenCommand', awsError('AccessDenied', 'not authorized to perform sts:GetSessionToken'));
        fillIamKeyForm(store);

        await store.applySettings();

        // The session itself still works: the failure is silent by design.
        assert.equal(store.state.view.error, null);
        assert.equal(store.state.view.active, true);
        assert.equal(fake.callsOf('ListObjectsCommand').length, 1);

        // ...but nothing was persisted.
        assert.equal(storedSession(env), null);
        assert.equal(env.sessionStorage.__map.size, 0);
        assert.equal(store.state.sessionPersisted, false);

        const dump = storageDump(env);
        assert.ok(!dump.includes(RAW_ACCESS_KEY), 'raw access key id must not be in storage');
        assert.ok(!dump.includes(RAW_SECRET), 'raw secret access key must not be in storage');
    } finally {
        env.uninstall();
    }
});

test('IAM keys are exchanged for STS credentials, and only those are persisted', async () => {
    const { env, store } = await setupStore({ config: singleRoleConfig() });
    try {
        const sts = stsCredentials();
        fake.on('GetSessionTokenCommand', sts);
        fillIamKeyForm(store);

        await store.applySettings();

        // The exchange itself is signed with the raw keys...
        assert.equal(fake.callsOf('GetSessionTokenCommand').length, 1);
        assert.equal(fake.clientConfigs.sts.at(-1).credentials.accessKeyId, RAW_ACCESS_KEY);
        assert.equal(fake.inputsOf('GetSessionTokenCommand')[0].DurationSeconds, 3600);

        // ...and only the temporary credentials are written.
        const blob = storedSession(env);
        assert.ok(blob, 'a session should be persisted');
        assert.equal(blob.cred.accessKeyId, sts.Credentials.AccessKeyId);
        assert.equal(blob.cred.secretAccessKey, sts.Credentials.SecretAccessKey);
        assert.equal(blob.cred.sessionToken, sts.Credentials.SessionToken);
        assert.equal(blob.expiresAt, sts.Credentials.Expiration.toISOString());
        assert.equal(blob.bucket, 'my-bucket');
        assert.equal(store.state.sessionPersisted, true);
        assert.equal(store.state.sessionExpiresAt, sts.Credentials.Expiration.toISOString());

        const dump = storageDump(env);
        assert.ok(!dump.includes(RAW_ACCESS_KEY), 'raw access key id must not be in storage');
        assert.ok(!dump.includes(RAW_SECRET), 'raw secret access key must not be in storage');
    } finally {
        env.uninstall();
    }
});

test('with persist-session off nothing is stored and no STS exchange is attempted', async () => {
    const { env, store } = await setupStore({ config: singleRoleConfig({ persist: false }) });
    try {
        fake.on('GetSessionTokenCommand', stsCredentials());
        fillIamKeyForm(store);

        await store.applySettings();

        // The exchange is gated on persist-session: with it off the raw keys are
        // used directly and never leave memory.
        assert.equal(fake.callsOf('GetSessionTokenCommand').length, 0);
        assert.equal(store.state.view.active, true);
        assert.equal(env.sessionStorage.__map.size, 0);
        assert.equal(store.state.sessionPersisted, false);
    } finally {
        env.uninstall();
    }
});

test('a session with temporary credentials survives sessionStorage failing', async () => {
    const { env, store } = await setupStore({ config: singleRoleConfig() });
    try {
        env.sessionStorage.failOnSet = true;
        const s = store.state.settings;
        s.auth = 'temp';
        s.region = 'eu-central-1';
        s.cred = {
            accessKeyId: 'ASIAUSERSUPPLIED',
            secretAccessKey: 'user-supplied-secret',
            sessionToken: 'user-supplied-token',
        };
        s.entered_bucket = 'my-bucket';

        await store.applySettings();

        // Storage is best-effort: a quota error must not break the live session.
        assert.equal(store.state.view.error, null);
        assert.equal(store.state.view.active, true);
        assert.equal(store.state.sessionPersisted, false);
        assert.equal(env.sessionStorage.__map.size, 0);
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// 2. The OIDC id_token / IdentityId never reach storage
// ---------------------------------------------------------------------------

test('the OIDC id_token and Cognito IdentityId are never written to storage', async () => {
    const { env, store } = await setupStore({
        config: roleSelectionConfig(),
        oidcClient: oidcClientStub(),
    });
    try {
        fake.on('GetIdCommand', { IdentityId: IDENTITY_ID });
        fake.on('GetCredentialsForIdentityCommand', {
            Credentials: {
                AccessKeyId: 'ASIACOGNITOKEY',
                SecretKey: 'cognito-temporary-secret',
                SessionToken: 'cognito-session-token',
                Expiration: new Date(Date.now() + 3600_000),
            },
        });

        await store.signInWithOidc();

        // Sanity: the token really was used, so the assertions below are not
        // passing just because the token never existed.
        assert.equal(fake.inputsOf('GetIdCommand')[0].Logins['idp.example'], ID_TOKEN);
        assert.equal(store.state.oidc.signedIn, true);
        assert.deepEqual(store.state.oidc.roles, [
            { role: 'ReadOnly', arn: ARN_READONLY },
            { role: 'Admin', arn: ARN_ADMIN },
        ]);
        // cognito:preferred_role wins over the first role in the claim.
        assert.equal(store.state.oidc.selectedArn, ARN_ADMIN);
        assert.equal(fake.inputsOf('GetCredentialsForIdentityCommand')[0].CustomRoleArn, ARN_ADMIN);

        store.state.settings.auth = 'oidc';
        store.state.settings.entered_bucket = 'my-bucket';
        await store.applySettings();

        const blob = storedSession(env);
        assert.ok(blob, 'the OIDC session should be persisted');
        assert.equal(blob.oidc, true);
        assert.equal(blob.selectedArn, ARN_ADMIN);
        assert.equal(blob.cred.sessionToken, 'cognito-session-token');

        const dump = storageDump(env);
        assert.ok(!dump.includes(ID_TOKEN), 'the id_token must not be in storage');
        assert.ok(!dump.includes(IDENTITY_ID), 'the Cognito IdentityId must not be in storage');
        // Only the three credential fields are stored under cred.
        assert.deepEqual(Object.keys(blob.cred).sort(), ['accessKeyId', 'secretAccessKey', 'sessionToken']);
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// 3./4. Restoring a stored session
// ---------------------------------------------------------------------------

test('an expired stored session is discarded without being used', async () => {
    const { env, store } = await setupStore({ config: singleRoleConfig() });
    try {
        seedStoredSession(env, { expiresAt: new Date(Date.now() - 1000).toISOString() });

        const restored = await store.restoreSession();

        assert.equal(restored, false);
        assert.equal(storedSession(env), null, 'the expired blob should be removed');
        // The expired credentials must never be put on the wire.
        assert.equal(fake.callsOf('ListObjectsCommand').length, 0);
        assert.equal(fake.callsOf('HeadBucketCommand').length, 0);
        assert.equal(store.state.view.active, false);
    } finally {
        env.uninstall();
    }
});

test('a stored session without a session token is ignored', async () => {
    const { env, store } = await setupStore({ config: singleRoleConfig() });
    try {
        // A hand-crafted/legacy blob holding raw keys must not be usable.
        seedStoredSession(env, {
            cred: { accessKeyId: RAW_ACCESS_KEY, secretAccessKey: RAW_SECRET, sessionToken: '' },
        });

        const restored = await store.restoreSession();

        assert.equal(restored, false);
        assert.equal(fake.callsOf('ListObjectsCommand').length, 0);
        assert.equal(store.state.view.active, false);
        assert.equal(store.state.settings.cred.accessKeyId, '');
    } finally {
        env.uninstall();
    }
});

test('restoreSession does nothing when persist-session is off', async () => {
    const { env, store } = await setupStore({ config: singleRoleConfig({ persist: false }) });
    try {
        seedStoredSession(env);

        const restored = await store.restoreSession();

        assert.equal(restored, false);
        assert.equal(fake.callsOf('ListObjectsCommand').length, 0);
        assert.equal(store.state.view.active, false);
    } finally {
        env.uninstall();
    }
});

test('a credential error during restore discards the session and returns to Settings', async () => {
    const { env, store } = await setupStore({ config: singleRoleConfig() });
    try {
        seedStoredSession(env);
        fake.on('ListObjectsCommand', awsError('ExpiredToken', 'The provided token has expired.'));

        const restored = await store.restoreSession();

        assert.equal(restored, false);
        assert.equal(storedSession(env), null, 'the stale session should be cleared');
        assert.equal(store.state.sessionPersisted, false);
        // App.mounted() opens the Settings modal when view.active is false.
        assert.equal(store.state.view.active, false);
        assert.equal(store.state.view.error, null);
        assert.deepEqual(store.state.settings.cred, {
            accessKeyId: '', secretAccessKey: '', sessionToken: '',
        });
        assert.equal(store.state.sessionExpiresAt, null);
        assert.equal(store.state.oidc.signedIn, false);
    } finally {
        env.uninstall();
    }
});

test('AccessDenied during restore keeps the session (valid credentials, no permission)', async () => {
    const { env, store } = await setupStore({ config: singleRoleConfig() });
    try {
        const blob = seedStoredSession(env);
        fake.on('ListObjectsCommand', awsError('AccessDenied', 'Access Denied'));

        const restored = await store.restoreSession();

        // AccessDenied is deliberately not an authN error, but authZ error: the credentials are
        // fine, so signing the user out would be wrong.
        assert.equal(restored, true);
        assert.equal(store.state.view.active, true);
        assert.equal(store.state.view.error.code, 'AccessDenied');
        const kept = storedSession(env);
        assert.ok(kept, 'the session should still be stored');
        assert.equal(kept.cred.sessionToken, blob.cred.sessionToken);
        assert.equal(store.state.sessionPersisted, true);
    } finally {
        env.uninstall();
    }
});

test('a restored session is used for listing and stays persisted', async () => {
    const { env, store } = await setupStore({ config: singleRoleConfig() });
    try {
        const blob = seedStoredSession(env, { prefix: 'docs/' });
        fake.on('ListObjectsCommand', {
            Contents: [{ Key: 'docs/a.txt', Size: 3 }],
            CommonPrefixes: [],
            IsTruncated: false,
        });

        const restored = await store.restoreSession();

        assert.equal(restored, true);
        assert.equal(store.state.view.active, true);
        assert.equal(store.state.view.objects.length, 1);
        assert.equal(store.state.settings.prefix, 'docs/');
        // The stored temporary credentials are what got used.
        assert.equal(fake.clientConfigs.s3.at(-1).credentials.sessionToken, blob.cred.sessionToken);
        assert.equal(store.state.sessionExpiresAt, blob.expiresAt);
        assert.equal(store.state.sessionPersisted, true);
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// 5. signOut()
// ---------------------------------------------------------------------------

test('signOut clears storage, the expiry, and the in-memory id_token', async () => {
    const { env, store } = await setupStore({
        config: roleSelectionConfig(),
        oidcClient: oidcClientStub(),
    });
    try {
        fake.on('GetIdCommand', { IdentityId: IDENTITY_ID });
        fake.on('GetCredentialsForIdentityCommand', {
            Credentials: {
                AccessKeyId: 'ASIACOGNITOKEY',
                SecretKey: 'cognito-temporary-secret',
                SessionToken: 'cognito-session-token',
                Expiration: new Date(Date.now() + 3600_000),
            },
        });
        await store.signInWithOidc();
        store.state.settings.auth = 'oidc';
        store.state.settings.entered_bucket = 'my-bucket';
        await store.applySettings();
        assert.ok(storedSession(env), 'precondition: a session is stored');

        store.signOut();

        assert.equal(env.sessionStorage.__map.size, 0);
        assert.equal(store.state.sessionPersisted, false);
        assert.equal(store.state.sessionExpiresAt, null);
        assert.equal(store.state.view.active, false);
        assert.deepEqual(store.state.settings.cred, {
            accessKeyId: '', secretAccessKey: '', sessionToken: '',
        });
        assert.equal(store.state.oidc.signedIn, false);
        assert.equal(store.state.oidc.selectedArn, null);
        assert.deepEqual(store.state.oidc.roles, []);

        // Switching roles must fail now: the id_token is gone from memory, so no
        // new credentials can be issued without signing in again.
        const credentialCallsBefore = fake.callsOf('GetCredentialsForIdentityCommand').length;
        await store.selectRole(ARN_READONLY);
        assert.match(store.state.oidc.error, /no longer in memory/);
        assert.equal(fake.callsOf('GetCredentialsForIdentityCommand').length, credentialCallsBefore);
    } finally {
        env.uninstall();
    }
});

// The default deployment (no config.json) never persists anything, and that
// used to hide the only way to end a session: the sign-out button was gated on
// a persisted session. The credentials still sit in memory for the life of the
// page, so signOut() must clear them regardless -- and the SDK must stop
// carrying them on the very next client it builds.
test('signOut clears in-memory credentials even when nothing was persisted', async () => {
    const { env, store } = await setupStore({ config: singleRoleConfig({ persist: false }) });
    try {
        fillIamKeyForm(store);
        await store.applySettings();
        assert.equal(store.state.view.active, true);
        assert.equal(store.state.sessionPersisted, false, 'precondition: nothing stored');
        assert.equal(env.sessionStorage.__map.size, 0, 'precondition: storage untouched');
        const before = fake.clientConfigs.s3.at(-1);
        assert.equal(before.credentials.accessKeyId, store.state.settings.cred.accessKeyId,
            'precondition: the SDK client was built with the raw keys from the form');

        store.signOut();

        assert.deepEqual(store.state.settings.cred, { accessKeyId: '', secretAccessKey: '', sessionToken: '' });
        assert.equal(store.state.view.active, false);
        assert.equal(store.state.sessionExpiresAt, null);

        // Any client built from now on must carry no credentials at all.
        const built = fake.clientConfigs.s3.length;
        await store.refresh().catch(() => {}); // fails without a bucket; we only need the client it constructs
        if (fake.clientConfigs.s3.length > built) {
            assert.equal('credentials' in fake.clientConfigs.s3.at(-1), false, 'SDK client still carries credentials');
        }
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// MFA sign-in is signed with the keys in the form
// ---------------------------------------------------------------------------

const MFA_SERIAL = 'arn:aws:iam::111122223333:mfa/explorer-user';
const OTHER_ACCESS_KEY = 'AKIAI44QH8DHBEXAMPLE';
const OTHER_SECRET = 'other-long-lived-secret';

function fillMfaForm(store, { accessKeyId = RAW_ACCESS_KEY, secretAccessKey = RAW_SECRET, region = 'eu-west-1', code = '123456' } = {}) {
    fillIamKeyForm(store, { region });
    const s = store.state.settings;
    s.mfa = { use: 'yes', code };
    s.cred = { accessKeyId, secretAccessKey, sessionToken: '' };
}

// s3-service.js keeps the SDK credentials across this file's tests, so sign
// out first: the SDK then holds no keys, as on a new page.
async function setupMfaStore(config = singleRoleConfig()) {
    const ctx = await setupStore({ config });
    ctx.store.signOut();
    fake.on('ListMFADevicesCommand', { MFADevices: [{ SerialNumber: MFA_SERIAL }] });
    return ctx;
}

test('a first MFA sign-in signs ListMFADevices and GetSessionToken with the form keys in the form region', async () => {
    const { env, store } = await setupMfaStore();
    try {
        const sts = stsCredentials();
        fake.on('GetSessionTokenCommand', sts);
        fillMfaForm(store);

        await store.applySettings();

        const raw = { accessKeyId: RAW_ACCESS_KEY, secretAccessKey: RAW_SECRET };
        assert.equal(fake.clientConfigs.iam.length, 1);
        assert.deepEqual(fake.clientConfigs.iam[0].credentials, raw);
        assert.equal(fake.clientConfigs.iam[0].region, 'eu-west-1');
        assert.equal(fake.clientConfigs.sts.length, 1);
        assert.deepEqual(fake.clientConfigs.sts[0].credentials, raw);
        assert.equal(fake.clientConfigs.sts[0].region, 'eu-west-1');
        assert.deepEqual(fake.inputsOf('GetSessionTokenCommand'), [
            { DurationSeconds: 3600, SerialNumber: MFA_SERIAL, TokenCode: '123456' },
        ]);

        assert.equal(fake.clientConfigs.s3.at(-1).credentials.sessionToken, sts.Credentials.SessionToken);
        assert.equal(storedSession(env).cred.sessionToken, sts.Credentials.SessionToken);
        const dump = storageDump(env);
        assert.ok(!dump.includes(RAW_ACCESS_KEY), 'raw access key id must not be in storage');
        assert.ok(!dump.includes(RAW_SECRET), 'raw secret access key must not be in storage');
    } finally {
        env.uninstall();
    }
});

test('a second MFA sign-in with other keys signs with those keys, not the earlier session', async () => {
    const { env, store } = await setupMfaStore();
    try {
        fake.on('GetSessionTokenCommand', stsCredentials());
        fillMfaForm(store);
        await store.applySettings();
        const iamBefore = fake.clientConfigs.iam.length;
        const stsBefore = fake.clientConfigs.sts.length;

        fillMfaForm(store, { accessKeyId: OTHER_ACCESS_KEY, secretAccessKey: OTHER_SECRET, region: 'eu-north-1', code: '654321' });
        await store.applySettings();

        const other = { accessKeyId: OTHER_ACCESS_KEY, secretAccessKey: OTHER_SECRET };
        const iam = fake.clientConfigs.iam.slice(iamBefore);
        const sts = fake.clientConfigs.sts.slice(stsBefore);
        assert.equal(iam.length, 1);
        assert.deepEqual(iam[0].credentials, other);
        assert.equal(iam[0].region, 'eu-north-1');
        assert.equal(sts.length, 1);
        assert.deepEqual(sts[0].credentials, other);
        assert.equal(sts[0].region, 'eu-north-1');
        assert.equal(fake.inputsOf('GetSessionTokenCommand').at(-1).TokenCode, '654321');
    } finally {
        env.uninstall();
    }
});

test('an MFA sign-in asks STS for the session length set in config.json', async () => {
    const config = singleRoleConfig();
    config.aws.durationSeconds = 900;
    const { env, store } = await setupMfaStore(config);
    try {
        fake.on('GetSessionTokenCommand', stsCredentials());
        fillMfaForm(store);

        await store.applySettings();

        assert.equal(fake.inputsOf('GetSessionTokenCommand').at(-1).DurationSeconds, 900);
    } finally {
        env.uninstall();
    }
});

test('a refused MFA code rethrows the STS error and applies no session credentials', async () => {
    const { env, store } = await setupMfaStore();
    try {
        const denied = awsError('AccessDenied', 'MultiFactorAuthentication failed with invalid MFA one time pass code.');
        fake.on('GetSessionTokenCommand', denied);
        fillMfaForm(store, { code: '000000' });

        await assert.rejects(() => store.applySettings(), (err) => err === denied);

        assert.deepEqual(fake.clientConfigs.sts.at(-1).credentials,
            { accessKeyId: RAW_ACCESS_KEY, secretAccessKey: RAW_SECRET }, 'STS refused the code for the form keys');
        assert.equal(fake.clientConfigs.s3.length, 0, 'no S3 client was built');
        assert.equal(fake.callsOf('HeadBucketCommand').length, 0);
        assert.equal(fake.callsOf('ListObjectsCommand').length, 0);
        assert.equal(store.state.view.active, false);
        assert.equal(store.state.sessionExpiresAt, null);
        assert.equal(env.sessionStorage.__map.size, 0);

        await store.refresh().catch(() => {});
        assert.equal('credentials' in fake.clientConfigs.s3.at(-1), false);
        assert.equal(fake.clientConfigs.s3.at(-1).region, 'us-east-1');
    } finally {
        env.uninstall();
    }
});

test('with a bucket open, a refused MFA code leaves the next S3 call on the earlier session', async () => {
    const { env, store } = await setupMfaStore();
    try {
        const earlier = stsCredentials();
        fake.on('GetSessionTokenCommand', earlier);
        fillMfaForm(store);
        await store.applySettings();
        assert.equal(store.state.view.active, true, 'precondition: a bucket is open');

        fake.on('GetSessionTokenCommand', awsError('AccessDenied', 'MultiFactorAuthentication failed with invalid MFA one time pass code.'));
        fillMfaForm(store, { accessKeyId: OTHER_ACCESS_KEY, secretAccessKey: OTHER_SECRET, region: 'eu-north-1', code: '000000' });
        await assert.rejects(() => store.applySettings(), /MultiFactorAuthentication failed/);
        assert.deepEqual(fake.clientConfigs.sts.at(-1).credentials, { accessKeyId: OTHER_ACCESS_KEY, secretAccessKey: OTHER_SECRET });
        assert.equal(fake.clientConfigs.sts.at(-1).region, 'eu-north-1');

        const built = fake.clientConfigs.s3.length;
        await store.refresh();
        assert.ok(fake.clientConfigs.s3.length > built, 'the listing built a client');
        const cfg = fake.clientConfigs.s3.at(-1);
        assert.deepEqual(cfg.credentials, {
            accessKeyId: earlier.Credentials.AccessKeyId,
            secretAccessKey: earlier.Credentials.SecretAccessKey,
            sessionToken: earlier.Credentials.SessionToken,
        });
        assert.equal(cfg.region, 'eu-west-1');
    } finally {
        env.uninstall();
    }
});
