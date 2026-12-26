// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Phase 4: the store's OIDC flows (app/store.js).
//
// Complements Phase 1 (which pinned what is/is not persisted) and Phase 2
// (the popup client itself). Here the subject is the store's orchestration:
//
//   - config fail-fast validation: a broken config.json is reported at load
//     time and sign-in refuses to start;
//   - the default single-role path: IdP options + redirect URI wiring, the
//     AssumeRoleWithWebIdentity exchange, error surfacing;
//   - the role-selection path: roles-claim parsing variants, the preferred-
//     role guard, and selectRole() switching (cached IdentityId, server-side
//     CustomRoleArn, live-view re-credentialing, failure keeping the old
//     role).
//
// window.OidcClient is stubbed per test (Phase 2 tested the real client);
// everything downstream of it is the real store + service code against the
// fake SDK.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAwsSdk } from './helpers/fake-aws-sdk.mjs';
import { installBrowserEnv, freshImport } from './helpers/browser-env.mjs';

const ID_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.phase4-id-token.signature';
const ARN_READONLY = 'arn:aws:iam::111122223333:role/ExplorerReadOnly';
const ARN_ADMIN = 'arn:aws:iam::111122223333:role/ExplorerAdmin';
const ARN_FORGED = 'arn:aws:iam::999988887777:role/NotGranted';

function idp(extra = {}) {
    return {
        authorizeUrl: 'https://idp.example/oauth2/authorize',
        tokenUrl: 'https://idp.example/oauth2/token',
        clientId: 'client-123',
        scope: 'openid profile',
        ...extra,
    };
}

// durationSeconds deliberately NOT 3600: the app's fallback default is 3600,
// so a distinct value proves the config is actually forwarded.
function singleRoleConfig(extra = {}) {
    return {
        idp: idp({ identityProvider: 'EntraID' }),
        aws: { region: 'eu-central-1', roleArn: ARN_READONLY, durationSeconds: 7200 },
        ...extra,
    };
}

function roleSelectionConfig(extra = {}) {
    return {
        idp: idp(),
        aws: {
            region: 'eu-central-1',
            identityPoolRegion: 'eu-west-1',
            identityPoolId: 'eu-west-1:pool-abc',
            loginProviderKey: 'idp.example',
        },
        'role-selection': true,
        ...extra,
    };
}

// A window.OidcClient stub that records the options signInPopup received.
function oidcStub({ claims, reject } = {}) {
    const stub = {
        calls: [],
        async signInPopup(opts) {
            stub.calls.push(opts);
            if (reject) throw reject;
            return {
                idToken: {
                    raw: ID_TOKEN,
                    claims: claims ?? { sub: 'user-1' },
                },
            };
        },
    };
    return stub;
}

// ONE fake for the whole file, reset between tests. store.js imports
// './s3-service.js' without freshImport's cache-busting query, so s3-service
// (which destructures window.AwsSdk at module scope) is evaluated once per
// process and keeps whichever fake was installed first. Creating a fake per
// test would leave every test after the first scripting a fake nobody reads.
const fake = createFakeAwsSdk();

async function setupStore({ config, oidcClient, pathname } = {}) {
    fake.reset();
    fake.on('ListObjectsCommand', { Contents: [], CommonPrefixes: [], IsTruncated: false });
    const env = installBrowserEnv({ sdk: fake.sdk, config, oidcClient, pathname });
    const store = await freshImport('store.js');
    await store.loadOidcConfig();
    return { fake, env, store };
}

function stsCreds() {
    return {
        Credentials: {
            AccessKeyId: 'ASIASINGLEROLE',
            SecretAccessKey: 'single-role-secret',
            SessionToken: 'single-role-token',
            Expiration: new Date(Date.now() + 7200_000),
        },
    };
}

function cognitoCreds(label) {
    return {
        Credentials: {
            AccessKeyId: `ASIA${label}`,
            SecretKey: `${label}-secret`,
            SessionToken: `${label}-token`,
            Expiration: new Date(Date.now() + 3600_000),
        },
    };
}

// ---------------------------------------------------------------------------
// Config fail-fast validation
// ---------------------------------------------------------------------------

test('a single-role config without aws.roleArn fails fast and sign-in refuses to start', async () => {
    const stub = oidcStub();
    const { env, store } = await setupStore({
        config: { idp: idp(), aws: { region: 'eu-central-1' } }, // no roleArn
        oidcClient: stub,
    });
    try {
        assert.match(store.state.oidc.error, /aws\.roleArn.*required/);

        await store.signInWithOidc();

        assert.equal(stub.calls.length, 0, 'the popup flow must not start on a broken config');
        assert.match(store.state.oidc.error, /aws\.roleArn/);
        assert.equal(store.state.oidc.signedIn, false);
    } finally {
        env.uninstall();
    }
});

test('a role-selection config without identity pool settings fails fast', async () => {
    const stub = oidcStub();
    const { env, store } = await setupStore({
        config: {
            idp: idp(),
            aws: { region: 'eu-central-1', roleArn: ARN_READONLY }, // pool fields missing
            'role-selection': true,
        },
        oidcClient: stub,
    });
    try {
        assert.match(store.state.oidc.error, /identityPoolId.*loginProviderKey|loginProviderKey.*identityPoolId/);

        await store.signInWithOidc();
        assert.equal(stub.calls.length, 0);
        assert.equal(store.state.oidc.signedIn, false);
    } finally {
        env.uninstall();
    }
});

test('a valid config enables OIDC and only fills the region when it is still empty', async () => {
    const first = await setupStore({ config: singleRoleConfig() });
    try {
        assert.equal(first.store.state.settings.oidcEnabled, true);
        assert.equal(first.store.state.oidc.error, null);
        assert.equal(first.store.state.settings.region, 'eu-central-1', 'config region used as default');
        assert.equal(first.store.state.settings.roleSelection, false);
    } finally {
        first.env.uninstall();
    }

    // A region the user already chose is not overwritten by the config.
    const second = await setupStore({ config: null });
    try {
        second.store.state.settings.region = 'us-west-2';
        second.env.setConfig(singleRoleConfig());
        await second.store.loadOidcConfig();
        assert.equal(second.store.state.settings.region, 'us-west-2');
    } finally {
        second.env.uninstall();
    }
});

test('without config.json OIDC stays hidden and sign-in reports it as not configured', async () => {
    const { env, store } = await setupStore({ config: null });
    try {
        assert.equal(store.state.settings.oidcEnabled, false);
        assert.equal(store.state.oidcConfig, null);

        await store.signInWithOidc();
        assert.match(store.state.oidc.error, /not configured/);
    } finally {
        env.uninstall();
    }
});

test('a config.json missing the idp or aws section is ignored for OIDC, but its top-level flags are read', async () => {
    const { env, store } = await setupStore({ config: { idp: idp(), 'allow-access-keys': true } }); // no aws
    try {
        assert.equal(store.state.settings.oidcEnabled, false);
        assert.equal(store.state.oidcConfig, null);
        assert.equal(store.state.oidc.error, null);
        // The OIDC block is skipped, but allow-access-keys is still honoured,
        // so the long-term access-key method stays selectable.
        assert.equal(store.state.settings.allowAccessKeys, true);
        assert.equal(store.state.settings.auth, 'auth');
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// Single-role sign-in (the default AssumeRoleWithWebIdentity path)
// ---------------------------------------------------------------------------

test('single-role sign-in wires the IdP config and computes the callback redirect URI', async () => {
    const stub = oidcStub();
    const { env, store } = await setupStore({
        config: singleRoleConfig(),
        oidcClient: stub,
        pathname: '/app/index.html', // deployed under a sub-path
    });
    try {
        fake.on('AssumeRoleWithWebIdentityCommand', stsCreds());

        await store.signInWithOidc();

        assert.equal(stub.calls.length, 1);
        const opts = stub.calls[0];
        assert.equal(opts.authorizeUrl, 'https://idp.example/oauth2/authorize');
        assert.equal(opts.tokenUrl, 'https://idp.example/oauth2/token');
        assert.equal(opts.clientId, 'client-123');
        assert.equal(opts.scope, 'openid profile');
        assert.equal(opts.identityProvider, 'EntraID');
        // The filename is replaced, the directory kept: callback.html must sit
        // next to index.html or the IdP redirect goes nowhere.
        assert.equal(opts.redirectUri, 'https://explorer.example/app/callback.html');
    } finally {
        env.uninstall();
    }
});

test('single-role sign-in exchanges the id_token via AssumeRoleWithWebIdentity', async () => {
    const stub = oidcStub({ claims: { sub: 'subject-42' } });
    const { env, store } = await setupStore({ config: singleRoleConfig(), oidcClient: stub });
    try {
        const creds = stsCreds();
        fake.on('AssumeRoleWithWebIdentityCommand', creds);

        await store.signInWithOidc();

        const input = fake.inputsOf('AssumeRoleWithWebIdentityCommand')[0];
        assert.equal(input.RoleArn, ARN_READONLY);
        assert.equal(input.WebIdentityToken, ID_TOKEN);
        assert.equal(input.RoleSessionName, 'subject-42', 'session name is the token subject');
        assert.equal(input.DurationSeconds, 7200, 'config duration forwarded, not the 3600 default');

        assert.equal(store.state.settings.cred.accessKeyId, creds.Credentials.AccessKeyId);
        assert.equal(store.state.settings.cred.sessionToken, creds.Credentials.SessionToken);
        assert.equal(store.state.settings.region, 'eu-central-1');
        assert.equal(store.state.oidc.signedIn, true);
        assert.equal(store.state.oidc.busy, false);
        assert.equal(store.state.oidc.expiresAt, creds.Credentials.Expiration.toISOString());
        assert.deepEqual(store.state.oidc.roles, [], 'no role picker in single-role mode');
    } finally {
        env.uninstall();
    }
});

async function sessionNameFor(claims) {
    const { env, store } = await setupStore({ config: singleRoleConfig(), oidcClient: oidcStub({ claims }) });
    try {
        fake.on('AssumeRoleWithWebIdentityCommand', stsCreds());
        await store.signInWithOidc();
        return fake.inputsOf('AssumeRoleWithWebIdentityCommand')[0].RoleSessionName;
    } finally {
        env.uninstall();
    }
}

test('the session name keeps a valid sub and replaces the characters STS refuses', async () => {
    const cases = [
        ['subject-42', 'subject-42'],
        ['a+b=c,d.e@f-g_h', 'a+b=c,d.e@f-g_h'],
        ['kX3-q_Zt9LmP0aBcDeFgHiJkLmNoPqRsTuVwXyZ0123', 'kX3-q_Zt9LmP0aBcDeFgHiJkLmNoPqRsTuVwXyZ0123'],
        ['3f2b8c1e-9d4a-4e6b-8f7c-1a2b3c4d5e6f', '3f2b8c1e-9d4a-4e6b-8f7c-1a2b3c4d5e6f'],
        ['auth0|123456', 'auth0_123456'],
        ['google-oauth2|103547991597142817347', 'google-oauth2_103547991597142817347'],
        ['samlp|conn|user@example.com', 'samlp_conn_user@example.com'],
        ['first last', 'first_last'],
        ['urn:user:7', 'urn_user_7'],
        ['josé', 'jos_'],
        ['a'.repeat(64), 'a'.repeat(64)],
        ['a'.repeat(65), 'a'.repeat(64)],
        [`auth0|${'9'.repeat(70)}`, `auth0_${'9'.repeat(58)}`],
    ];
    for (const [sub, expected] of cases) {
        assert.equal(await sessionNameFor({ sub }), expected, `sub "${sub}"`);
    }
});

test('a sub that leaves fewer than 2 characters gets the generated session name', async () => {
    for (const claims of [{ sub: 'x' }, { sub: 'é' }, { sub: '' }, {}]) {
        assert.match(await sessionNameFor(claims), /^s3-explorer-\d+$/, `claims ${JSON.stringify(claims)}`);
    }
});

test('a failed popup sign-in surfaces the error and leaves no credentials', async () => {
    const stub = oidcStub({ reject: new Error('OIDC state mismatch (possible CSRF). Aborting.') });
    const { env, store } = await setupStore({ config: singleRoleConfig(), oidcClient: stub });
    try {
        await store.signInWithOidc();

        assert.match(store.state.oidc.error, /state mismatch/);
        assert.equal(store.state.oidc.signedIn, false);
        assert.equal(store.state.oidc.busy, false);
        assert.equal(store.state.settings.cred.accessKeyId, '');
        assert.equal(fake.callsOf('AssumeRoleWithWebIdentityCommand').length, 0);
    } finally {
        env.uninstall();
    }
});

test('an AssumeRole failure surfaces the error instead of a signed-in state', async () => {
    const stub = oidcStub();
    const { env, store } = await setupStore({ config: singleRoleConfig(), oidcClient: stub });
    try {
        const denied = new Error('Not authorized to perform sts:AssumeRoleWithWebIdentity');
        denied.name = 'AccessDenied';
        fake.on('AssumeRoleWithWebIdentityCommand', denied);

        await store.signInWithOidc();

        assert.match(store.state.oidc.error, /AssumeRoleWithWebIdentity/);
        assert.equal(store.state.oidc.signedIn, false);
        assert.equal(store.state.settings.cred.sessionToken, '');
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// Role-selection: roles-claim parsing + the preferred-role guard
// ---------------------------------------------------------------------------

test('the roles claim accepts an already-parsed array and drops junk entries', async () => {
    const stub = oidcStub({
        claims: {
            sub: 'user-1',
            roles: [
                { role: 'ReadOnly', arn: ARN_READONLY },
                { arn: ARN_ADMIN }, // no label -> label defaults to the arn
                { role: 'NoArn' }, // no arn -> dropped
                null, // junk -> dropped
            ],
        },
    });
    const { env, store } = await setupStore({ config: roleSelectionConfig(), oidcClient: stub });
    try {
        fake.on('GetIdCommand', { IdentityId: 'eu-west-1:id-1' });
        fake.on('GetCredentialsForIdentityCommand', cognitoCreds('READONLY'));

        await store.signInWithOidc();

        assert.deepEqual(store.state.oidc.roles, [
            { role: 'ReadOnly', arn: ARN_READONLY },
            { role: ARN_ADMIN, arn: ARN_ADMIN },
        ]);
        // No preferred_role claim -> the first granted role is selected.
        assert.equal(store.state.oidc.selectedArn, ARN_READONLY);
    } finally {
        env.uninstall();
    }
});

test('a malformed roles claim yields a signed-in state with a clear no-roles error', async () => {
    const stub = oidcStub({ claims: { sub: 'user-1', roles: '{definitely not json' } });
    const { env, store } = await setupStore({ config: roleSelectionConfig(), oidcClient: stub });
    try {
        await store.signInWithOidc();

        assert.equal(store.state.oidc.signedIn, true, 'the sign-in itself succeeded');
        assert.match(store.state.oidc.error, /no assumable roles/);
        assert.deepEqual(store.state.oidc.roles, []);
        assert.equal(fake.callsOf('GetIdCommand').length, 0, 'no credentials are fetched without a role');
    } finally {
        env.uninstall();
    }
});

test('a preferred role outside the granted set is ignored in favor of the first granted role', async () => {
    const stub = oidcStub({
        claims: {
            sub: 'user-1',
            roles: JSON.stringify([{ role: 'ReadOnly', arn: ARN_READONLY }]),
            // A tampered/misconfigured token could point anywhere; the picker
            // must not preselect a role the user was not granted.
            'cognito:preferred_role': ARN_FORGED,
        },
    });
    const { env, store } = await setupStore({ config: roleSelectionConfig(), oidcClient: stub });
    try {
        fake.on('GetIdCommand', { IdentityId: 'eu-west-1:id-1' });
        fake.on('GetCredentialsForIdentityCommand', cognitoCreds('READONLY'));

        await store.signInWithOidc();

        assert.equal(store.state.oidc.selectedArn, ARN_READONLY);
        assert.equal(fake.inputsOf('GetCredentialsForIdentityCommand')[0].CustomRoleArn, ARN_READONLY);
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// selectRole (role switching)
// ---------------------------------------------------------------------------

// Sign in with two granted roles; ReadOnly becomes the default selection.
async function setupSignedIn() {
    const stub = oidcStub({
        claims: {
            sub: 'user-1',
            roles: JSON.stringify([
                { role: 'ReadOnly', arn: ARN_READONLY },
                { role: 'Admin', arn: ARN_ADMIN },
            ]),
        },
    });
    const ctx = await setupStore({ config: roleSelectionConfig(), oidcClient: stub });
    ctx.fake.on('GetIdCommand', { IdentityId: 'eu-west-1:id-1' });
    ctx.fake.queue('GetCredentialsForIdentityCommand', [cognitoCreds('READONLY')]);
    await ctx.store.signInWithOidc();
    assert.equal(ctx.store.state.oidc.selectedArn, ARN_READONLY, 'precondition');
    return ctx;
}

test('selectRole re-vends credentials for the new role without re-authenticating', async () => {
    const { env, store } = await setupSignedIn();
    try {
        fake.queue('GetCredentialsForIdentityCommand', [cognitoCreds('ADMIN')]);

        await store.selectRole(ARN_ADMIN);

        // No second GetId: the IdentityId from sign-in is reused. And no new
        // popup round trip: the in-memory id_token authorizes the switch.
        assert.equal(fake.callsOf('GetIdCommand').length, 1);
        const switchInput = fake.inputsOf('GetCredentialsForIdentityCommand')[1];
        assert.equal(switchInput.IdentityId, 'eu-west-1:id-1');
        assert.equal(switchInput.CustomRoleArn, ARN_ADMIN, 'the picked role is enforced server-side');
        assert.equal(switchInput.Logins['idp.example'], ID_TOKEN);

        assert.equal(store.state.oidc.selectedArn, ARN_ADMIN);
        assert.equal(store.state.settings.cred.sessionToken, 'ADMIN-token');
        assert.equal(store.state.oidc.busy, false);
        // The identity pool client runs in the pool's own region.
        assert.equal(fake.clientConfigs.cognitoIdentity.at(-1).region, 'eu-west-1');
        // View was never opened -> no refresh happened.
        assert.equal(fake.callsOf('ListObjectsCommand').length, 0);
    } finally {
        env.uninstall();
    }
});

test('selectRole on an open view re-credentials the client and refreshes the listing', async () => {
    const { env, store } = await setupSignedIn();
    try {
        // Open a bucket with the initial role first.
        store.state.settings.auth = 'oidc';
        store.state.settings.entered_bucket = 'my-bucket';
        await store.applySettings();
        assert.equal(store.state.view.active, true, 'precondition: a view is open');
        const listingsBefore = fake.callsOf('ListObjectsCommand').length;

        fake.queue('GetCredentialsForIdentityCommand', [cognitoCreds('ADMIN')]);
        await store.selectRole(ARN_ADMIN);

        assert.equal(fake.callsOf('ListObjectsCommand').length, listingsBefore + 1, 'the view refreshed');
        // The refresh ran with the NEW role's credentials.
        assert.equal(fake.clientConfigs.s3.at(-1).credentials.sessionToken, 'ADMIN-token');
        assert.equal(store.state.sessionExpiresAt, store.state.oidc.expiresAt);
    } finally {
        env.uninstall();
    }
});

test('a failed role switch keeps the current role and surfaces the error', async () => {
    const { env, store } = await setupSignedIn();
    try {
        const denied = new Error('Access to the role was denied by the identity pool');
        denied.name = 'NotAuthorizedException';
        fake.queue('GetCredentialsForIdentityCommand', [denied]);

        await store.selectRole(ARN_ADMIN);

        assert.match(store.state.oidc.error, /denied/);
        assert.equal(store.state.oidc.selectedArn, ARN_READONLY, 'the active role is unchanged');
        assert.equal(store.state.settings.cred.sessionToken, 'READONLY-token');
        assert.equal(store.state.oidc.busy, false);
    } finally {
        env.uninstall();
    }
});

test('selectRole is a no-op when the requested role is already active', async () => {
    const { env, store } = await setupSignedIn();
    try {
        const callsBefore = fake.callsOf('GetCredentialsForIdentityCommand').length;

        await store.selectRole(ARN_READONLY);

        assert.equal(fake.callsOf('GetCredentialsForIdentityCommand').length, callsBefore);
        assert.equal(store.state.oidc.selectedArn, ARN_READONLY);
    } finally {
        env.uninstall();
    }
});
