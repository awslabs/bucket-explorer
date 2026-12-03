// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Phase 2: security behavior of the OIDC popup client (oidc-client.js).
//
// oidc-client.js is a CLASSIC script, not an ES module: an IIFE that
// publishes window.OidcClient. Each test therefore loads its source with
// new Function('window', src)(env.window), which yields a fresh client bound
// to the current fake window -- no module cache involved. Bare globals inside
// the script (fetch, sessionStorage, setTimeout) resolve to whatever
// installBrowserEnv put on globalThis; crypto.subtle, TextEncoder, btoa/atob
// and BroadcastChannel are Node's REAL implementations, so the PKCE hashing
// and the COOP-resilient channel are exercised genuinely, not mocked.
//
// The popup/IdP side is simulated at exactly the boundary callback.html
// uses: window 'message' events (env.dispatchMessage stands in for
// window.opener.postMessage) and a real BroadcastChannel.
//
// Security invariants pinned here:
//   1. The authorize redirect carries a full PKCE S256 challenge, and the
//      challenge really is BASE64URL(SHA-256(verifier)) for the verifier
//      later sent to the token endpoint (cross-checked with node:crypto,
//      an implementation independent of the client's crypto.subtle).
//   2. The token exchange is a public-client exchange: no client_secret --
//      the PKCE verifier is the only proof.
//   3. A callback whose `state` does not match is rejected (CSRF guard) and
//      the auth code is NEVER exchanged.
//   4. postMessage from a foreign origin is ignored entirely.
//   5. IdP errors, popup blockers, timeouts and token-endpoint failures all
//      reject with clear errors, without leaking a pending listener.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

import { installBrowserEnv, rootUrl } from './helpers/browser-env.mjs';

const OIDC_SRC = readFileSync(new URL(rootUrl('oidc-client.js')), 'utf8');

const IDP = {
    authorizeUrl: 'https://idp.example/oauth2/authorize',
    tokenUrl: 'https://idp.example/oauth2/token',
    clientId: 'client-123',
    redirectUri: 'https://explorer.example/callback.html',
    scope: 'openid email',
};

// Evaluate the classic script against the fake window and hand back the
// published client. A fresh evaluation per test: nothing shared.
function loadClient(env) {
    new Function('window', OIDC_SRC)(env.window);
    return env.window.OidcClient;
}

// A structurally valid JWT with the given claims (signature is fake; the
// client never verifies signatures -- STS/the role trust policy do).
function makeJwt(claims) {
    const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    return `${b64u({ alg: 'RS256', typ: 'JWT' })}.${b64u(claims)}.fake-signature`;
}

// Register the token endpoint. Default: a successful exchange.
function routeToken(env, { status = 200, body } = {}) {
    const idToken = makeJwt({ sub: 'user-1', email: 'user@example.com' });
    env.route(IDP.tokenUrl, () => (status === 200
        ? {
            ok: true,
            status,
            json: async () => (body ?? { id_token: idToken, access_token: 'access-1', expires_in: 3600 }),
        }
        : {
            ok: false,
            status,
            text: async () => 'invalid_grant: authorization code expired',
        }));
    return idToken;
}

// signInPopup awaits crypto.subtle.digest (libuv threadpool) before opening the
// popup, so the tick count varies with load. Poll on setImmediate, bounded by time.
async function waitForPopup(env) {
    const deadline = performance.now() + 2000;
    while (env.openedWindows.length === 0) {
        if (performance.now() > deadline) throw new Error('popup was never opened');
        await new Promise((resolve) => setImmediate(resolve));
    }
    return env.openedWindows.at(-1);
}

// Start a sign-in and wait until the authorize popup is open (at which point
// the client's message listener and BroadcastChannel are registered too --
// they are set up synchronously right after window.open).
async function startSignIn(env, client, opts = {}) {
    const promise = client.signInPopup({ ...IDP, ...opts });
    promise.catch(() => {}); // settled later by each test; avoid unhandled-rejection noise
    const popup = await waitForPopup(env);
    const url = new URL(popup.url);
    return { promise, popup, url, params: url.searchParams };
}

// The payload callback.html posts on success, with the state echoed back.
function callbackPayload(params, overrides = {}) {
    return { type: 'oidc-callback', code: 'auth-code-1', state: params.get('state'), ...overrides };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------------------
// Authorize request
// ---------------------------------------------------------------------------

test('signInPopup validates its required options before doing anything', async () => {
    const env = installBrowserEnv({});
    try {
        const client = loadClient(env);
        const { tokenUrl, ...missingToken } = IDP;
        assert.ok(tokenUrl);
        await assert.rejects(() => client.signInPopup(missingToken), /required/);
        assert.equal(env.openedWindows.length, 0, 'no popup on invalid options');
        assert.equal(env.fetchCalls.length, 0, 'no network on invalid options');
    } finally {
        env.uninstall();
    }
});

test('the authorize URL carries the full OAuth + PKCE parameter set', async () => {
    const env = installBrowserEnv({});
    try {
        const client = loadClient(env);
        routeToken(env);
        const { promise, popup, url, params } = await startSignIn(env, client);

        assert.equal(url.origin + url.pathname, IDP.authorizeUrl);
        assert.equal(params.get('response_type'), 'code');
        assert.equal(params.get('client_id'), IDP.clientId);
        assert.equal(params.get('redirect_uri'), IDP.redirectUri);
        assert.equal(params.get('scope'), 'openid email');
        assert.equal(params.get('code_challenge_method'), 'S256');
        assert.match(params.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/, 'a base64url SHA-256 is 43 chars');
        assert.match(params.get('state'), /^[0-9a-f]{32}$/, '16 random bytes of state, hex-encoded');
        // Not configured -> must not be sent.
        assert.equal(params.get('identity_provider'), null);
        assert.equal(params.get('audience'), null);
        // Popup shape callback.html relies on.
        assert.equal(popup.name, 'aws-signin');

        env.dispatchMessage(callbackPayload(params));
        await promise;
    } finally {
        env.uninstall();
    }
});

test('identity_provider, audience and extra params are passed through when configured', async () => {
    const env = installBrowserEnv({});
    try {
        const client = loadClient(env);
        routeToken(env);
        const { promise, params } = await startSignIn(env, client, {
            identityProvider: 'EntraID',
            audience: 'api://explorer',
            extraAuthorizeParams: { prompt: 'login', skipme: null },
        });

        assert.equal(params.get('identity_provider'), 'EntraID');
        assert.equal(params.get('audience'), 'api://explorer');
        assert.equal(params.get('prompt'), 'login');
        assert.equal(params.get('skipme'), null, 'null extra params are dropped');

        env.dispatchMessage(callbackPayload(params));
        await promise;
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// PKCE + token exchange
// ---------------------------------------------------------------------------

test('the code_challenge is the real S256 hash of the verifier sent to the token endpoint', async () => {
    const env = installBrowserEnv({});
    try {
        const client = loadClient(env);
        routeToken(env);
        const { promise, params } = await startSignIn(env, client);
        env.dispatchMessage(callbackPayload(params));
        await promise;

        const tokenCall = env.fetchCalls.find((c) => c.url === IDP.tokenUrl);
        const body = new URLSearchParams(tokenCall.init.body);
        const verifier = body.get('code_verifier');
        assert.match(verifier, /^[0-9a-f]{96}$/, '48 random bytes of verifier, hex-encoded');

        // Independent implementation: node:crypto, not the client's
        // crypto.subtle. If either side computed S256 wrong, this differs.
        const expected = createHash('sha256').update(verifier).digest('base64url');
        assert.equal(params.get('code_challenge'), expected);
    } finally {
        env.uninstall();
    }
});

test('the token exchange carries no client secret and returns the parsed tokens', async () => {
    const env = installBrowserEnv({});
    try {
        const client = loadClient(env);
        const idToken = routeToken(env);
        const { promise, params } = await startSignIn(env, client);
        env.dispatchMessage(callbackPayload(params));
        const result = await promise;

        const tokenCall = env.fetchCalls.find((c) => c.url === IDP.tokenUrl);
        assert.equal(tokenCall.init.method, 'POST');
        assert.equal(tokenCall.init.headers['Content-Type'], 'application/x-www-form-urlencoded');

        // Exactly these five fields -- a public client's PKCE exchange. Any
        // extra field (client_secret above all) is a spec violation here.
        const body = new URLSearchParams(tokenCall.init.body);
        assert.deepEqual([...body.keys()].sort(), [
            'client_id', 'code', 'code_verifier', 'grant_type', 'redirect_uri',
        ]);
        assert.equal(body.get('grant_type'), 'authorization_code');
        assert.equal(body.get('code'), 'auth-code-1');
        assert.ok(!tokenCall.init.body.toLowerCase().includes('secret'));

        // Round trip: claims decoded from the JWT the endpoint returned.
        assert.equal(result.idToken.raw, idToken);
        assert.equal(result.idToken.claims.sub, 'user-1');
        assert.equal(result.accessToken, 'access-1');
        assert.equal(result.expiresIn, 3600);

        // Hygiene: the PKCE verifier and state do not linger in storage.
        assert.equal(env.sessionStorage.getItem('oidc.verifier'), null);
        assert.equal(env.sessionStorage.getItem('oidc.state'), null);
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// CSRF / origin defenses
// ---------------------------------------------------------------------------

test('a state mismatch rejects the sign-in and the code is never exchanged', async () => {
    const env = installBrowserEnv({});
    try {
        const client = loadClient(env);
        // Deliberately NO token route: an exchange attempt would 404 loudly.
        const { promise, params } = await startSignIn(env, client);
        assert.ok(params.get('state'), 'precondition: a state was issued');

        env.dispatchMessage(callbackPayload(params, { state: 'evil-forged-state' }));

        await assert.rejects(promise, /state mismatch/i);
        assert.equal(env.fetchCalls.length, 0, 'the auth code must never reach the token endpoint');
        assert.equal(env.sessionStorage.getItem('oidc.verifier'), null, 'verifier is discarded');
        assert.equal(env.listenerCount('message'), 0, 'listener cleaned up');
    } finally {
        env.uninstall();
    }
});

test('messages from a foreign origin or of the wrong shape are ignored', async () => {
    const env = installBrowserEnv({});
    try {
        const client = loadClient(env);
        const { promise, params } = await startSignIn(env, client);

        // A perfectly valid payload -- but from the wrong origin.
        env.dispatchMessage(callbackPayload(params, { code: 'foreign-code' }), 'https://evil.example');
        // Same-origin junk: wrong type, empty data.
        env.dispatchMessage({ type: 'not-oidc', code: 'x' });
        env.dispatchMessage(null);
        await tick();

        assert.equal(env.fetchCalls.length, 0, 'nothing above may trigger an exchange');
        assert.equal(env.listenerCount('message'), 1, 'the client is still waiting');

        // The genuine same-origin callback still completes the flow.
        routeToken(env);
        env.dispatchMessage(callbackPayload(params));
        await promise;

        const body = new URLSearchParams(env.fetchCalls.find((c) => c.url === IDP.tokenUrl).init.body);
        assert.equal(body.get('code'), 'auth-code-1', 'the code exchanged is the same-origin one');
        assert.equal(env.listenerCount('message'), 0, 'listener cleaned up after success');
    } finally {
        env.uninstall();
    }
});

test('the BroadcastChannel path (COOP-resilient) completes the flow end to end', async () => {
    const env = installBrowserEnv({});
    let sender = null;
    try {
        const client = loadClient(env);
        routeToken(env);
        const { promise, params } = await startSignIn(env, client);

        // Exactly what callback.html does: post on the state-keyed channel.
        // Node's BroadcastChannel is the real implementation.
        sender = new BroadcastChannel(`oidc-callback-${params.get('state')}`);
        sender.postMessage(callbackPayload(params));

        const result = await promise;
        assert.equal(result.idToken.claims.sub, 'user-1');
        assert.equal(env.listenerCount('message'), 0, 'message listener cleaned up too');
    } finally {
        if (sender) sender.close();
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// Failure modes
// ---------------------------------------------------------------------------

test('an IdP error callback rejects with the IdP error and skips the exchange', async () => {
    const env = installBrowserEnv({});
    try {
        const client = loadClient(env);
        const { promise, params } = await startSignIn(env, client);

        env.dispatchMessage({
            type: 'oidc-callback',
            error: 'access_denied',
            errorDescription: 'User cancelled the sign-in',
            state: params.get('state'),
        });

        await assert.rejects(promise, /access_denied: User cancelled the sign-in/);
        assert.equal(env.fetchCalls.length, 0);
        assert.equal(env.listenerCount('message'), 0);
    } finally {
        env.uninstall();
    }
});

test('a blocked popup rejects with actionable guidance', async () => {
    const env = installBrowserEnv({});
    try {
        const client = loadClient(env);
        env.popupBlocked = true;
        await assert.rejects(() => client.signInPopup(IDP), /Popup blocked by browser/);
        assert.equal(env.fetchCalls.length, 0);
    } finally {
        env.uninstall();
    }
});

test('the sign-in times out cleanly when no callback ever arrives', async () => {
    const env = installBrowserEnv({});
    try {
        const client = loadClient(env);
        // fastTimers collapses the 5-minute watchdog to an immediate fire.
        env.fastTimers();
        await assert.rejects(() => client.signInPopup(IDP), /timed out/i);
        assert.equal(env.listenerCount('message'), 0, 'no leaked listener after timeout');
        assert.equal(env.fetchCalls.length, 0);
    } finally {
        env.uninstall();
    }
});

test('a token-endpoint failure rejects with status and body excerpt', async () => {
    const env = installBrowserEnv({});
    try {
        const client = loadClient(env);
        routeToken(env, { status: 400 });
        const { promise, params } = await startSignIn(env, client);
        env.dispatchMessage(callbackPayload(params));

        await assert.rejects(promise, /Token exchange failed \(HTTP 400\): invalid_grant/);
    } finally {
        env.uninstall();
    }
});

test('a token response without an id_token rejects with a scope hint', async () => {
    const env = installBrowserEnv({});
    try {
        const client = loadClient(env);
        routeToken(env, { body: { access_token: 'access-only' } });
        const { promise, params } = await startSignIn(env, client);
        env.dispatchMessage(callbackPayload(params));

        await assert.rejects(promise, /did not include an id_token.*openid scope/);
    } finally {
        env.uninstall();
    }
});
