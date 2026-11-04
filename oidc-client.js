// Copyright 2025 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Minimal browser OIDC client: Authorization Code + PKCE (RFC 7636) for any
// provider that supports public clients. Hand-rolled to keep the bundle and
// the dependency surface small. Flow: open /authorize in a popup, receive the
// code when the popup lands on callback.html, exchange it at /token with the
// PKCE verifier, return the parsed tokens.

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

    // Wait for the popup's oidc-callback message, or time out after 5 minutes.
    // Two channels, first one wins: BroadcastChannel('oidc-callback-<state>'),
    // which survives Cross-Origin-Opener-Policy, and window.postMessage from
    // the opener, which does not. popup.closed is deliberately NOT polled:
    // under COOP (Cognito's hosted login sets it) it reads true while the popup
    // is still open, so a watchdog would report "cancelled" immediately.
    async function awaitPopupResult(popup, state) {
        if (!popup) {
            throw new Error('Popup blocked by browser. Allow popups for this site and try again.');
        }
        const TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
        return new Promise((resolve, reject) => {
            let done = false;
            let bc = null;
            let timeout = null; // finish() and the timeout reference each other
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
            // A declaration, so it is hoisted above finish(), which removes it.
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
        // Skips the hosted UI's IdP chooser (e.g. Cognito's identity_provider=EntraID).
        if (identityProvider) params.set('identity_provider', identityProvider);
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
