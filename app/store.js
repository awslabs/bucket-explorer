// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Reactive application store. Replaces the AngularJS SharedService + the
// cross-controller $broadcast wiring with a single Vue reactive object and
// plain methods. Components import this module and read/mutate `state`.

import { reactive } from 'vue';
import {
    awsState,
    listObjectsPage,
    correctClockSkew,
    getMfaSessionCredentials,
    getSessionToken,
    assumeRoleWithWebIdentity,
    getIdentityPoolCredentials,
    normalizeAwsError,
    isfolder,
} from './s3-service.js';

export const state = reactive({
    // Settings as chosen in the Settings modal.
    settings: {
        auth: 'auth', // 'auth' | 'temp' | 'oidc'
        region: '',
        bucket: '',
        entered_bucket: '',
        selected_bucket: '',
        buckets: [],
        delimiter: '/', // '/' folder view, '' bucket (flat) view
        prefix: '',
        cred: { accessKeyId: '', secretAccessKey: '', sessionToken: '' },
        mfa: { use: 'no', code: '' },
        oidcEnabled: false,
        // True when config.json enables the "role-selection" flow (Cognito
        // Identity Pool + CustomRoleArn role picker). Default false -> the
        // single-role AssumeRoleWithWebIdentity path is used unchanged.
        roleSelection: false,
    },

    // OIDC sign-in transient state. `roles`/`selectedArn` are only populated in
    // role-selection mode: roles is [{ role, arn }] from the token's `roles`
    // claim (drives the picker); selectedArn is the role the app is using.
    oidc: { busy: false, signedIn: false, error: null, expiresAt: null, roles: [], selectedArn: null },

    // True when a session is present in session storage. Informational only:
    // the "sign out" button does NOT depend on it, because the applied
    // credentials live in memory for the life of the page either way.
    sessionPersisted: false,

    // Active session's credential expiry is driving the timer and
    // pre-upload warning; it is "null" when the session has no expiry
    sessionExpiresAt: null,
    clock: Date.now(),

    // The live view.
    view: {
        active: false, // becomes true once a bucket has been queried
        loading: false,
        bucket: null,
        prefix: '',
        objects: [], // { key, isFolder, lastModified, size, storageClass }
        objectCount: 0,
        selected: [], // array of selected object keys
        error: null,
    },

    // OIDC config loaded from config.json (null until loaded / if absent).
    oidcConfig: null,

    // Files staged for upload (raw File objects, possibly with .fullPath).
    upload: { files: [] },

    // Objects/folders selected for download (rows captured when the
    // Download modal is opened): array of { key, isFolder, size }.
    download: { objects: [] },
});

// Set 1s interval so the session countdown (timer, pre-upload warning)
// stays live. Browser-only.
if (typeof window !== 'undefined') {
    setInterval(() => { state.clock = Date.now(); }, 1000);
}

// ---------------------------------------------------------------------------
// Session persistence (optional; controlled by "persist-session" in config)
// ---------------------------------------------------------------------------

const SESSION_KEY = 'bucket-explorer.session';
let _persistSession = false;
// The credentials actually applied to the SDK. For MFA these are STS session
// credentials, distinct from the raw keys typed into the form.
// We persist ephemeral keys, never the raw long-lived keys.
let _activeCredentials = null;
let _activeExpiresAt = null;
let _activeOidc = false;

// Role-selection (multi-role) mode state.
let _roleSelection = false; // mirrors state.settings.roleSelection
let _oidcConfigValid = true; // false when config.json fails fail-fast checks
let _oidcConfigError = null; // the clean config error message to surface
// Kept in memory only for the current page load -- never written to storage:
let _oidcIdToken = null; // the OIDC id_token, reused to switch roles
let _oidcIdentityId = null; // cached Cognito IdentityId, reused across switches

// ---------------------------------------------------------------------------
// OIDC config + sign-in
// ---------------------------------------------------------------------------

export async function loadOidcConfig() {
    try {
        const resp = await fetch('config.json', { cache: 'no-store' });
        if (!resp.ok) return;
        const cfg = await resp.json();
        if (!cfg || !cfg.idp || !cfg.aws) return;
        state.oidcConfig = cfg;
        state.settings.oidcEnabled = true;
        _persistSession = cfg['persist-session'] === true;
        _roleSelection = cfg['role-selection'] === true;
        state.settings.roleSelection = _roleSelection;

        // Fail fast: surface a clean config error now (visible in the OIDC
        // section of Settings) rather than a cryptic failure at sign-in.
        // role-selection on  -> identity pool fields are required.
        // role-selection off -> aws.roleArn is required (same logic).
        const aws = cfg.aws || {};
        _oidcConfigValid = true;
        _oidcConfigError = null;
        if (_roleSelection) {
            if (!aws.identityPoolId || !aws.loginProviderKey) {
                _oidcConfigValid = false;
                _oidcConfigError = 'OIDC config error: "role-selection" is enabled but '
                    + '"aws.identityPoolId" and/or "aws.loginProviderKey" are missing from config.json.';
            }
        } else if (!aws.roleArn) {
            _oidcConfigValid = false;
            _oidcConfigError = 'OIDC config error: "aws.roleArn" is required in config.json '
                + '(or enable "role-selection" and provide identity pool settings).';
        }
        if (!_oidcConfigValid) {
            state.oidc.error = _oidcConfigError;
        }

        if (cfg.aws.region && !state.settings.region) {
            state.settings.region = cfg.aws.region;
        }
    } catch {
        // No config.json -> OIDC option stays hidden, app works as before.
    }
}

// Parse the custom `roles` claim used by role-selection mode. The pre-token
// Lambda emits it as a JSON string: [{ "role": "<label>", "arn": "<roleArn>" }].
// Returns a normalized [{ role, arn }] array; tolerant of an already-parsed
// array and of malformed input (returns []).
function parseRolesClaim(claims) {
    const raw = claims && claims.roles;
    if (!raw) return [];
    let arr = raw;
    if (typeof raw === 'string') {
        try { arr = JSON.parse(raw); } catch { return []; }
    }
    if (!Array.isArray(arr)) return [];
    return arr
        .filter((r) => r && r.arn)
        .map((r) => ({ role: r.role || r.arn, arn: r.arn }));
}

// Exchange the in-memory id_token for temporary credentials for `arn` via the
// Cognito Identity Pool (enhanced flow). Caches the IdentityId so subsequent
// role switches skip GetId. Writes the creds + expiry into state.
async function fetchRoleCredentials(arn) {
    const cfg = state.oidcConfig;
    const res = await getIdentityPoolCredentials({
        identityPoolId: cfg.aws.identityPoolId,
        region: cfg.aws.identityPoolRegion || 'us-east-1',
        loginProviderKey: cfg.aws.loginProviderKey,
        idToken: _oidcIdToken,
        customRoleArn: arn,
        identityId: _oidcIdentityId,
    });
    _oidcIdentityId = res.identityId;
    state.settings.cred.accessKeyId = res.credentials.accessKeyId;
    state.settings.cred.secretAccessKey = res.credentials.secretAccessKey;
    state.settings.cred.sessionToken = res.credentials.sessionToken;
    state.oidc.selectedArn = arn;
    state.oidc.expiresAt = res.expiration && res.expiration.toISOString
        ? res.expiration.toISOString()
        : (res.expiration ? String(res.expiration) : null);
}

export async function signInWithOidc() {
    if (!state.oidcConfig) {
        state.oidc.error = 'OIDC is not configured (config.json missing).';
        return;
    }
    if (!_oidcConfigValid) {
        // Fail fast: don't start the flow with an invalid config.
        state.oidc = { busy: false, signedIn: false, error: _oidcConfigError, expiresAt: null, roles: [], selectedArn: null };
        return;
    }
    state.oidc = { busy: true, signedIn: false, error: null, expiresAt: null, roles: [], selectedArn: null };
    try {
        const cfg = state.oidcConfig;
        const redirectUri = `${window.location.origin}${window.location.pathname.replace(/[^/]*$/, '')}callback.html`;
        const tokens = await window.OidcClient.signInPopup({
            authorizeUrl: cfg.idp.authorizeUrl,
            tokenUrl: cfg.idp.tokenUrl,
            clientId: cfg.idp.clientId,
            redirectUri,
            scope: cfg.idp.scope || 'openid',
            // Optional: skip the hosted UI IdP chooser (e.g. "EntraID").
            identityProvider: cfg.idp.identityProvider,
        });

        if (_roleSelection) {
            // Role-selection mode: keep the token + identity in memory so the
            // user can switch roles without re-authenticating, expose the
            // granted roles for the picker, and fetch creds for the default.
            _oidcIdToken = tokens.idToken.raw;
            _oidcIdentityId = null;
            const claims = tokens.idToken.claims || {};
            const roles = parseRolesClaim(claims);
            const preferred = claims['cognito:preferred_role'] || null;
            const selectedArn = (preferred && roles.some((r) => r.arn === preferred))
                ? preferred
                : ((roles[0] && roles[0].arn) || null);
            state.oidc.roles = roles;
            state.oidc.signedIn = true;
            if (selectedArn) {
                await fetchRoleCredentials(selectedArn);
            } else {
                state.oidc.error = 'Signed in, but no assumable roles were found in the token.';
            }
            state.oidc.busy = false;
        } else {
            // Default single-role path: unchanged AssumeRoleWithWebIdentity.
            const creds = await assumeRoleWithWebIdentity({
                roleArn: cfg.aws.roleArn,
                webIdentityToken: tokens.idToken.raw,
                sessionName: tokens.idToken.claims.sub,
                durationSeconds: cfg.aws.durationSeconds || 3600,
            });
            state.settings.cred.accessKeyId = creds.AccessKeyId;
            state.settings.cred.secretAccessKey = creds.SecretAccessKey;
            state.settings.cred.sessionToken = creds.SessionToken;
            state.settings.region = cfg.aws.region;
            state.oidc.signedIn = true;
            state.oidc.busy = false;
            state.oidc.expiresAt = creds.Expiration && creds.Expiration.toISOString
                ? creds.Expiration.toISOString()
                : String(creds.Expiration);
        }
    } catch (err) {
        const ne = normalizeAwsError(err);
        state.oidc = { busy: false, signedIn: false, error: ne.message || String(ne), expiresAt: null, roles: [], selectedArn: null };
    }
}

// Role-selection mode: switch to a different granted role. Re-vends creds for
// `arn` (validated server-side against cognito:roles) reusing the cached
// id_token + IdentityId -- no re-login. If a bucket is already open, re-applies
// the new creds and refreshes the view; otherwise the next "Query S3" uses them.
export async function selectRole(arn) {
    if (!_roleSelection || !arn) return;
    if (arn === state.oidc.selectedArn && state.settings.cred.sessionToken && !state.view.error) {
        return; // already active
    }
    if (!_oidcIdToken) {
        state.oidc.error = 'Your sign-in is no longer in memory (e.g. after a reload). Sign in again to switch roles.';
        return;
    }
    state.oidc.busy = true;
    state.oidc.error = null;
    try {
        await fetchRoleCredentials(arn);
        if (state.view.active) {
            const credentials = {
                accessKeyId: state.settings.cred.accessKeyId,
                secretAccessKey: state.settings.cred.secretAccessKey,
                sessionToken: state.settings.cred.sessionToken,
            };
            awsState.update({ region: state.settings.region, credentials });
            _activeCredentials = credentials;
            _activeExpiresAt = state.oidc.expiresAt;
            _activeOidc = true;
            state.sessionExpiresAt = state.oidc.expiresAt;
            await refresh();
        }
    } catch (err) {
        const ne = normalizeAwsError(err);
        state.oidc.error = ne.message || String(ne);
    } finally {
        state.oidc.busy = false;
    }
}

// ---------------------------------------------------------------------------
// Apply settings (the "Query S3" action) and sign out
// ---------------------------------------------------------------------------

let _skewCorrected = false;

export async function applySettings() {
    const s = state.settings;
    s.bucket = s.selected_bucket || s.entered_bucket;

    // Remember manually entered buckets.
    if (s.entered_bucket && !s.buckets.includes(s.entered_bucket)) {
        s.buckets = [...s.buckets, s.entered_bucket].sort();
    }
    s.selected_bucket = s.bucket;
    s.entered_bucket = '';

    // Credentials: OIDC and temp both produce session-token creds; MFA
    // exchanges raw keys for a session token. There is no anonymous path.
    // durationSeconds (from config.json, shared with the OIDC path) sets the
    // MFA/IAM STS session lifetime; undefined -> STS default.
    const cfgDuration = (state.oidcConfig && state.oidcConfig.aws)
        ? state.oidcConfig.aws.durationSeconds
        : undefined;
    let credentials;
    let expiresAt = state.oidc.expiresAt || null;
    if (s.auth === 'auth' && s.mfa.use === 'yes') {
        const mfa = await getMfaSessionCredentials({ tokenCode: s.mfa.code, durationSeconds: cfgDuration });
        credentials = {
            accessKeyId: mfa.accessKeyId,
            secretAccessKey: mfa.secretAccessKey,
            sessionToken: mfa.sessionToken,
        };
        // Capture the STS expiry so a persisted MFA session is subject to the
        // same client-side expiry as OIDC sessions.
        if (mfa.expiration) {
            expiresAt = new Date(mfa.expiration).toISOString();
        }
    } else {
        credentials = {
            accessKeyId: s.cred.accessKeyId,
            secretAccessKey: s.cred.secretAccessKey,
            ...(s.cred.sessionToken ? { sessionToken: s.cred.sessionToken } : {}),
        };
        // IAM-key login (auth mode, no MFA, no session token): when session
        // persistence is enabled, exchange the long-lived keys for temporary
        // STS credentials via GetSessionToken.
        // The exchange is controlled by persist-session setting; with it set to false,
        // the raw keys are used directly.
        if (_persistSession && s.auth === 'auth' && s.mfa.use !== 'yes' && !credentials.sessionToken) {
            // Apply the raw keys first so the GetSessionToken call is signed.
            awsState.update({ region: s.region, credentials });
            try {
                const sess = await getSessionToken({ durationSeconds: cfgDuration });
                credentials = {
                    accessKeyId: sess.accessKeyId,
                    secretAccessKey: sess.secretAccessKey,
                    sessionToken: sess.sessionToken,
                };
                if (sess.expiration) {
                    expiresAt = new Date(sess.expiration).toISOString();
                }
            } catch {
                // GetSessionToken unavailable/denied -> keep the raw keys for
                // the live session. They carry no session token, so saveSession
                // will not persist them.
            }
        }
    }

    awsState.update({ region: s.region, credentials });

    // Remember the applied credentials for session persistence (these are the
    // STS session creds for MFA, not the raw form keys).
    _activeCredentials = credentials;
    _activeExpiresAt = expiresAt;
    _activeOidc = state.oidc.signedIn;
    state.sessionExpiresAt = expiresAt;

    if (!_skewCorrected) {
        await correctClockSkew(s.bucket);
        _skewCorrected = true;
    }

    await refresh();
}

export function signOut() {
    awsState.update({ region: 'us-east-1', credentials: null });
    state.settings.cred = { accessKeyId: '', secretAccessKey: '', sessionToken: '' };
    state.settings.auth = 'auth';
    state.settings.bucket = '';
    state.settings.entered_bucket = '';
    state.settings.selected_bucket = state.settings.buckets[0] || '';
    state.oidc = { busy: false, signedIn: false, error: null, expiresAt: null, roles: [], selectedArn: null };
    state.view.active = false;
    state.view.objects = [];
    state.view.objectCount = 0;
    state.view.selected = [];
    state.view.bucket = null;
    state.view.prefix = '';
    _activeCredentials = null;
    _activeExpiresAt = null;
    _activeOidc = false;
    _oidcIdToken = null;
    _oidcIdentityId = null;
    state.sessionExpiresAt = null;
    clearSession();
}

// ---------------------------------------------------------------------------
// Session persistence helpers
// ---------------------------------------------------------------------------

// Persist the active session to sessionStorage so a reload does not require
// re-authentication.
// - Only kicks in when "persist-session" is set to "true" in app config,
// - Only temporary (session-token) credentials -- raw long-lived IAM keys are never written to storage.
function saveSession() {
    if (!_persistSession) { state.sessionPersisted = false; return; }
    if (!_activeCredentials || !_activeCredentials.sessionToken || !state.settings.bucket) {
        clearSession();
        return;
    }
    const s = state.settings;
    const blob = {
        v: 1,
        region: s.region,
        bucket: s.bucket,
        buckets: s.buckets,
        auth: s.auth,
        delimiter: s.delimiter,
        prefix: s.prefix || '',
        cred: {
            accessKeyId: _activeCredentials.accessKeyId,
            secretAccessKey: _activeCredentials.secretAccessKey,
            sessionToken: _activeCredentials.sessionToken,
        },
        oidc: _activeOidc,
        // Role-selection: remember the active role for display on restore.
        // The id_token is deliberately NOT persisted, so switching roles after
        // a reload requires signing in again.
        selectedArn: _activeOidc ? state.oidc.selectedArn : null,
        expiresAt: _activeExpiresAt,
    };
    try {
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(blob));
        state.sessionPersisted = true;
    } catch {
        // Storage unavailable/full -> skip persistence silently.
        state.sessionPersisted = false;
    }
}

// Try to restore a persisted session on startup.
// Returns "true" if a non-expired session
// was restored and the view was refreshed.
export async function restoreSession() {
    if (!_persistSession) return false;
    let blob = null;
    try {
        blob = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
    } catch {
        blob = null;
    }
    if (!blob || !blob.cred || !blob.cred.sessionToken || !blob.bucket) return false;
    if (blob.expiresAt && Date.parse(blob.expiresAt) <= Date.now()) {
        clearSession();
        return false;
    }

    const s = state.settings;
    s.region = blob.region || s.region;
    s.bucket = blob.bucket;
    s.selected_bucket = blob.bucket;
    s.buckets = blob.buckets || [];
    s.auth = blob.auth || 'auth';
    s.delimiter = blob.delimiter || '/';
    s.prefix = blob.prefix || '';
    s.cred = {
        accessKeyId: blob.cred.accessKeyId,
        secretAccessKey: blob.cred.secretAccessKey,
        sessionToken: blob.cred.sessionToken,
    };

    _activeCredentials = { ...s.cred };
    _activeExpiresAt = blob.expiresAt || null;
    _activeOidc = !!blob.oidc;
    state.sessionExpiresAt = blob.expiresAt || null;
    if (blob.oidc) {
        state.oidc.signedIn = true;
        state.oidc.expiresAt = blob.expiresAt || null;
        // Active role is known for display; roles list is not restored, so the
        // picker stays hidden until the user signs in again (no in-memory token).
        state.oidc.selectedArn = blob.selectedArn || null;
    }

    awsState.update({ region: s.region, credentials: s.cred });
    if (!_skewCorrected) {
        await correctClockSkew(s.bucket);
        _skewCorrected = true;
    }
    await refresh();

    // The client-side expiry guard above can still pass while the credentials
    // are already rejected server-side (clock skew, or a session stored without
    // an expiry).
    // In that case refresh() leaves an auth error in the view -- discard the stall
    // session and fall-back to the Settings modal instead of showing the user
    // an error screen.
    if (isAuthError(state.view.error)) {
        clearSession();
        discardRestoredSession();
        return false;
    }
    return true;
}

// STS/S3 error codes meaning the credentials themselves are invalid or expired
// (in contrast to AccessDenied where creadentials are valid, but without permission,
// which mustn't discard the session).
const AUTH_ERROR_CODES = new Set([
    'ExpiredToken',
    'ExpiredTokenException',
    'TokenRefreshRequired',
    'RequestExpired',
    'InvalidToken',
    'InvalidAccessKeyId',
    'InvalidClientTokenId',
    'SignatureDoesNotMatch',
    'AuthFailure',
    'UnrecognizedClientException',
    'CredentialsError',
]);

function isAuthError(err) {
    if (!err) return false;
    return AUTH_ERROR_CODES.has(err.code) || AUTH_ERROR_CODES.has(err.name);
}

// Roll back the transient state populated by a failed restore so the app boots
// cleanly into the Settings modal (App.mounted opens it when view.active is
// false).
// Region/bucket/buckets are preserved.
function discardRestoredSession() {
    state.view.active = false;
    state.view.error = null;
    state.view.bucket = null;
    state.view.prefix = '';
    state.view.objects = [];
    state.view.objectCount = 0;
    state.settings.cred = { accessKeyId: '', secretAccessKey: '', sessionToken: '' };
    state.oidc = { busy: false, signedIn: false, error: null, expiresAt: null, roles: [], selectedArn: null };
    _activeCredentials = null;
    _activeExpiresAt = null;
    _activeOidc = false;
    _oidcIdToken = null;
    _oidcIdentityId = null;
    state.sessionExpiresAt = null;
}

function clearSession() {
    try {
        sessionStorage.removeItem(SESSION_KEY);
    } catch {
        // ignore
    }
    state.sessionPersisted = false;
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

export async function navigateTo(prefix) {
    state.settings.prefix = prefix;
    await refresh();
}

export async function refresh() {
    const s = state.settings;
    state.view.active = true;
    state.view.loading = true;
    state.view.error = null;
    state.view.bucket = s.bucket;
    state.view.prefix = s.prefix || '';
    state.view.objects = [];
    state.view.objectCount = 0;
    state.view.selected = [];

    try {
        let marker;
        do {

            const data = await listObjectsPage({
                Bucket: s.bucket,
                Prefix: s.prefix,
                Delimiter: s.delimiter,
                Marker: marker,
            });

            const contents = data.Contents || [];
            const prefixes = data.CommonPrefixes || [];

            for (const value of contents) {
                if (value.Key === data.Prefix) continue; // skip the folder placeholder itself
                state.view.objects.push({
                    key: value.Key,
                    isFolder: isfolder(value.Key),
                    lastModified: value.LastModified || null,
                    size: value.Size,
                    storageClass: value.StorageClass || null,
                });
            }
            for (const p of prefixes) {
                state.view.objects.push({
                    key: p.Prefix,
                    isFolder: true,
                    lastModified: null,
                    size: null,
                    storageClass: null,
                });
            }
            state.view.objectCount = state.view.objects.length;

            marker = data.IsTruncated
                ? (data.NextMarker || (contents.length ? contents[contents.length - 1].Key : undefined))
                : undefined;
        } while (marker);
    } catch (err) {
        state.view.error = normalizeAwsError(err);
    } finally {
        state.view.loading = false;
        saveSession();
    }
}
