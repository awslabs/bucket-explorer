// Copyright 2025 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Minimal browser OIDC client implementing Authorization Code + PKCE
// (RFC 7636) targeted at AWS IAM Identity Center, but compatible with any
// standards-compliant OIDC provider that supports public clients with PKCE.
//
// Hand-rolled rather than pulling in oidc-client-ts to keep the bundle small
// and the dependency surface minimal. The flow: open the IdP /authorize URL
// in a popup, wait for the popup to postMessage the auth code back to us
// after it lands on our /callback page, exchange the code for an ID token at
// /token using the PKCE verifier, return the parsed token to the caller.
//
// The corresponding popup-side code lives in callback.html.
//
// Browser globals used here: window, fetch, sessionStorage, crypto,
// TextEncoder, btoa, atob. (No /* global */ directive needed -- the ESLint
// config supplies the browser globals.)

(function (global) {
    'use strict';

    const SS_VERIFIER = 'oidc.verifier';
    const SS_STATE = 'oidc.state';

    function randomString(byteLength) {
        const buf = new Uint8Array(byteLength);
        crypto.getRandomValues(buf);
        return Array.from(buf, b => b.toString(16).padStart(2, '0')).join('');
    }

    function b64urlFromBytes(bytes) {
        let s = '';
        for (let i = 0; i < bytes.byteLength; i++) {
            s += String.fromCharCode(bytes[i]);
        }
        return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    function b64urlDecode(s) {
        const padded = s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=');
        return atob(padded);
    }

    async function sha256(input) {
        const data = new TextEncoder().encode(input);
        return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
    }

    function parseIdTokenClaims(idToken) {
        const parts = idToken.split('.');
        if (parts.length !== 3) throw new Error('Invalid ID token format');
        return JSON.parse(b64urlDecode(parts[1]));
    }

    // Open a popup window, wait until either:
    // - it broadcasts an oidc-callback to us (success), or
    // - we time out after several (5 in our case) minutes.
    //
    // Note: we deliberately do NOT poll and rely on "popup.closed". Modern IdPs (including
    // Cognito's hosted login) set Cross-Origin-Opener-Policy: same-origin
    // when the popup navigates to the IdP origin, which severs the opener
    // relationship. A "famous" side-effect of that is that "popup.closed" returns true even
    // while the popup is open, so any watchdog that treats popup.closed as
    // "user cancelled", misbehaves and thinks popup was immmediately closed.
    //
    // We accept the message via two channels and use whichever arrives first:
    //   1. BroadcastChannel('oidc-callback-<state>'). Works even when the
    //      IdP set Cross-Origin-Opener-Policy on the popup.
    //   2. window.postMessage from the popup's opener. Works when COOP is lax.
    async function awaitPopupResult(popup, state) {
        if (!popup) {
            throw new Error('Popup blocked by browser. Allow popups for this site and try again.');
        }
        const TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
        return new Promise((resolve, reject) => {
            let done = false;
            let bc = null;
            // Declared up front: finish() and the timeout reference each other,
            // and finish() only ever runs after the assignment below.
            let timeout = null;
            function finish(fn, arg) {
                if (done) return;
                done = true;
                clearTimeout(timeout);
                window.removeEventListener('message', onMessage);
                try { if (bc) bc.close(); } catch { /* ignore */ }
                fn(arg);
            }
            const handlePayload = (data) => {
                if (!data || data.type !== 'oidc-callback') return;
                if (data.error) {
                    finish(reject, new Error(`${data.error}: ${data.errorDescription || ''}`.trim()));
                } else {
                    finish(resolve, { code: data.code, state: data.state });
                }
            };
            // A function declaration (not an arrow) so it is hoisted above
            // finish(), which removes this exact listener.
            function onMessage(e) {
                if (e.origin !== window.location.origin) return;
                handlePayload(e.data);
            }
            window.addEventListener('message', onMessage);

            try {
                if (typeof BroadcastChannel === 'function') {
                    bc = new BroadcastChannel('oidc-callback-' + state);
                    bc.onmessage = (e) => handlePayload(e.data);
                }
            } catch { /* ignore, fall back to postMessage only */ }

            timeout = setTimeout(() => {
                finish(reject, new Error('Sign-in timed out. Close the popup and try again.'));
            }, TIMEOUT_MS);
        });
    }

    // Public entrypoint. Returns { idToken: { raw, claims }, accessToken, refreshToken?, expiresIn? }.
    async function signInPopup(opts) {
        const {
            authorizeUrl, tokenUrl, clientId, redirectUri, scope, audience,
            identityProvider, extraAuthorizeParams, popupFeatures,
        } = opts;
        if (!authorizeUrl || !tokenUrl || !clientId || !redirectUri) {
            throw new Error('signInPopup: authorizeUrl, tokenUrl, clientId, and redirectUri are required');
        }

        const codeVerifier = randomString(48);
        const codeChallenge = b64urlFromBytes(await sha256(codeVerifier));
        const state = randomString(16);

        sessionStorage.setItem(SS_VERIFIER, codeVerifier);
        sessionStorage.setItem(SS_STATE, state);

        const params = new URLSearchParams({
            response_type: 'code',
            client_id: clientId,
            redirect_uri: redirectUri,
            scope: scope || 'openid',
            code_challenge: codeChallenge,
            code_challenge_method: 'S256',
            state,
        });
        if (audience) params.set('audience', audience);
        // Skip the hosted UI's IdP chooser and go straight to a specific
        // upstream provider (e.g. Cognito's `identity_provider=EntraID`).
        if (identityProvider) params.set('identity_provider', identityProvider);
        // Any additional provider-specific authorize params.
        if (extraAuthorizeParams && typeof extraAuthorizeParams === 'object') {
            for (const [k, v] of Object.entries(extraAuthorizeParams)) {
                if (v !== undefined && v !== null) params.set(k, String(v));
            }
        }

        const features = popupFeatures || 'width=520,height=720';
        const popup = window.open(`${authorizeUrl}?${params.toString()}`, 'aws-signin', features);

        let result;
        try {
            result = await awaitPopupResult(popup, state);
        } finally {
            sessionStorage.removeItem(SS_STATE);
        }

        const expectedState = sessionStorage.getItem(SS_STATE) || state;
        if (result.state !== expectedState && result.state !== state) {
            sessionStorage.removeItem(SS_VERIFIER);
            throw new Error('OIDC state mismatch (possible CSRF). Aborting.');
        }

        const verifier = sessionStorage.getItem(SS_VERIFIER) || codeVerifier;
        sessionStorage.removeItem(SS_VERIFIER);

        const tokenBody = new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: clientId,
            code: result.code,
            redirect_uri: redirectUri,
            code_verifier: verifier,
        });

        const tokenResp = await fetch(tokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: tokenBody.toString(),
        });

        if (!tokenResp.ok) {
            const bodyText = await tokenResp.text().catch(() => '');
            throw new Error(`Token exchange failed (HTTP ${tokenResp.status}): ${bodyText.slice(0, 300)}`);
        }

        const tokens = await tokenResp.json();
        if (!tokens.id_token) {
            throw new Error('Token response did not include an id_token. Did you request the openid scope?');
        }

        const claims = parseIdTokenClaims(tokens.id_token);
        return {
            idToken: { raw: tokens.id_token, claims },
            accessToken: tokens.access_token || null,
            refreshToken: tokens.refresh_token || null,
            expiresIn: tokens.expires_in || null,
        };
    }

    global.OidcClient = { signInPopup };
}(window));
