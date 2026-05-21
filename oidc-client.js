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
/* global window, fetch, sessionStorage, crypto, TextEncoder, btoa, atob */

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
    // - it postMessages an oidc-callback to us (success), or
    // - it closes without posting (user cancelled).
    async function awaitPopupResult(popup) {
        if (!popup) {
            throw new Error('Popup blocked by browser. Allow popups for this site and try again.');
        }
        return new Promise((resolve, reject) => {
            let done = false;
            function finish(fn, arg) {
                if (done) return;
                done = true;
                clearInterval(watchdog);
                window.removeEventListener('message', onMessage);
                fn(arg);
            }
            const onMessage = (e) => {
                if (e.origin !== window.location.origin) return;
                if (!e.data || e.data.type !== 'oidc-callback') return;
                if (e.data.error) {
                    finish(reject, new Error(`${e.data.error}: ${e.data.errorDescription || ''}`.trim()));
                } else {
                    finish(resolve, { code: e.data.code, state: e.data.state });
                }
            };
            window.addEventListener('message', onMessage);
            const watchdog = setInterval(() => {
                if (popup.closed) finish(reject, new Error('Sign-in popup closed before completion'));
            }, 500);
        });
    }

    // Public entrypoint. Returns { idToken: { raw, claims }, accessToken, refreshToken?, expiresIn? }.
    async function signInPopup(opts) {
        const { authorizeUrl, tokenUrl, clientId, redirectUri, scope, audience, popupFeatures } = opts;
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

        const features = popupFeatures || 'width=520,height=720';
        const popup = window.open(`${authorizeUrl}?${params.toString()}`, 'aws-signin', features);

        let result;
        try {
            result = await awaitPopupResult(popup);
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
