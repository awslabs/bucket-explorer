// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Reactive application store: one Vue reactive `state` object plus the actions
// that mutate it. Components import this module directly.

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
        // Deployment opt-in for long-term access keys; off unless exactly true.
        allowAccessKeys: false,
        // config.json "role-selection": Cognito Identity Pool + role picker
        // instead of the single-role AssumeRoleWithWebIdentity path.
        roleSelection: false,
    },

    // OIDC sign-in transient state. roles ([{ role, arn }] from the token's
    // `roles` claim) and selectedArn are only set in role-selection mode.
    oidc: { busy: false, signedIn: false, error: null, expiresAt: null, roles: [], selectedArn: null },

    // Informational only: sign-out does not depend on it, because the applied
    // credentials live in memory either way.
    sessionPersisted: false,

    // Drives the countdown and the pre-upload warning; null = no expiry.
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

    // Rows selected for download, captured when the dialog opens: [{ key, isFolder, size }].
    download: { objects: [] },
});

// Drives the session countdown. Browser-only.
if (typeof window !== 'undefined') {
    setInterval(() => { state.clock = Date.now(); }, 1000);
}

// ---------------------------------------------------------------------------
// Session persistence (optional; controlled by "persist-session" in config)
// ---------------------------------------------------------------------------

const SESSION_KEY = 'bucket-explorer.session';
let _persistSession = false;
// The credentials applied to the SDK: for MFA the STS session credentials, not
// the raw keys typed into the form. Only ephemeral credentials are persisted.
let _activeCredentials = null;
let _activeExpiresAt = null;
let _activeOidc = false;

// Role-selection (multi-role) mode.
let _roleSelection = false;
let _oidcConfigValid = true;
let _oidcConfigError = null;
// In memory for this page load only, never written to storage.
let _oidcIdToken = null; // reused to switch roles
let _oidcIdentityId = null; // cached Cognito IdentityId

// ---------------------------------------------------------------------------
// OIDC config + sign-in
// ---------------------------------------------------------------------------

export async function loadOidcConfig() {
    try {
        const resp = await fetch('config.json', { cache: 'no-store' });
        if (!resp.ok) return;
        const cfg = await resp.json();
        if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return;

        // Read outside the idp/aws block so they work without OIDC.
        // Non-boolean values count as false.
        state.settings.allowAccessKeys = cfg['allow-access-keys'] === true;
        _persistSession = cfg['persist-session'] === true;

        // The OIDC option is enabled only when both idp and aws are present.
        if (cfg.idp && cfg.aws) {
            state.oidcConfig = cfg;
            state.settings.oidcEnabled = true;
            _roleSelection = cfg['role-selection'] === true;
            state.settings.roleSelection = _roleSelection;

            // Fail fast with a clear config error in Settings, not a cryptic one at sign-in.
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
        }
    } catch {
        // No/invalid config.json: OIDC stays hidden, flags keep defaults.
    } finally {
        // Runs on every exit path, so a hidden 'auth' is never left selected.
        enforceAuthMethod();
    }
}

// Hidden 'auth' falls back to OIDC if enabled, else temporary credentials.
function enforceAuthMethod() {
    if (!state.settings.allowAccessKeys && state.settings.auth === 'auth') {
        state.settings.auth = state.settings.oidcEnabled ? 'oidc' : 'temp';
    }
}

// The pre-token Lambda emits `roles` as a JSON string
// [{ "role": "<label>", "arn": "<roleArn>" }]. Returns [{ role, arn }];
// tolerates an already-parsed array; [] on malformed input.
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

// id_token -> credentials for `arn` via the Identity Pool; caches the
// IdentityId so later switches skip GetId. Writes creds + expiry into state.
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
            identityProvider: cfg.idp.identityProvider, // optional: skips the hosted UI's IdP chooser
        });

        if (_roleSelection) {
            // Keep the token in memory so roles can be switched without
            // re-authenticating; fetch credentials for the default role.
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
            // Single-role path.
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

// Switch to another granted role (Cognito validates it against cognito:roles)
// reusing the cached id_token, no re-login. With a bucket open the view is
// re-credentialed and refreshed; otherwise the next Open bucket uses them.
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
// Apply settings (the Open bucket action) and sign out
// ---------------------------------------------------------------------------

let _skewCorrected = false;

export async function applySettings() {
    const s = state.settings;

    // Refuse here too: the UI hides the method, but no other path may apply raw keys.
    if (s.auth === 'auth' && !s.allowAccessKeys) {
        throw new Error('Long-term AWS access keys are disabled on this deployment '
            + '(config.json "allow-access-keys").');
    }

    s.bucket = s.selected_bucket || s.entered_bucket;

    // Remember manually entered buckets.
    if (s.entered_bucket && !s.buckets.includes(s.entered_bucket)) {
        s.buckets = [...s.buckets, s.entered_bucket].sort();
    }
    s.selected_bucket = s.bucket;
    s.entered_bucket = '';

    // config.json's durationSeconds (shared with OIDC) sets the MFA/IAM STS
    // session lifetime; undefined -> the STS default.
    const cfgDuration = (state.oidcConfig && state.oidcConfig.aws)
        ? state.oidcConfig.aws.durationSeconds
        : undefined;
    let credentials;
    let expiresAt = state.oidc.expiresAt || null;
    if (s.auth === 'auth' && s.mfa.use === 'yes') {
        const mfa = await getMfaSessionCredentials({
            tokenCode: s.mfa.code,
            durationSeconds: cfgDuration,
            region: s.region,
            credentials: { accessKeyId: s.cred.accessKeyId, secretAccessKey: s.cred.secretAccessKey },
        });
        credentials = {
            accessKeyId: mfa.accessKeyId,
            secretAccessKey: mfa.secretAccessKey,
            sessionToken: mfa.sessionToken,
        };
        // So a persisted MFA session expires client-side like an OIDC one.
        if (mfa.expiration) {
            expiresAt = new Date(mfa.expiration).toISOString();
        }
    } else {
        credentials = {
            accessKeyId: s.cred.accessKeyId,
            secretAccessKey: s.cred.secretAccessKey,
            ...(s.cred.sessionToken ? { sessionToken: s.cred.sessionToken } : {}),
        };
        // Raw IAM keys with persistence on: exchange them for STS session
        // credentials, so only expiring credentials ever reach storage. With
        // persistence off the raw keys are used directly.
        if (_persistSession && s.auth === 'auth' && s.mfa.use !== 'yes' && !credentials.sessionToken) {
            awsState.update({ region: s.region, credentials }); // GetSessionToken is signed with the raw keys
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
                // GetSessionToken denied: keep the raw keys for the live
                // session. Without a session token, saveSession() will not
                // persist them.
            }
        }
    }

    awsState.update({ region: s.region, credentials });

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
    // Fall back if long-term keys are disabled, so a hidden method is not left selected.
    enforceAuthMethod();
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

// Persist the active session so a reload skips re-authentication. Only with
// "persist-session" on, and only session-token credentials: raw long-lived
// IAM keys are never written to storage.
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
        // For display on restore. The id_token is NOT persisted, so switching
        // roles after a reload means signing in again.
        selectedArn: _activeOidc ? state.oidc.selectedArn : null,
        expiresAt: _activeExpiresAt,
    };
    try {
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(blob));
        state.sessionPersisted = true;
    } catch {
        state.sessionPersisted = false; // storage unavailable or full
    }
}

// Restore a persisted session on startup. True when a non-expired session was
// restored and the view refreshed.
export async function restoreSession() {
    if (!_persistSession) return false;
    let blob;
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
    // Restored sessions hold session-token credentials, so a hidden 'auth' becomes 'temp'
    // (never 'oidc': blob.oidc is false here).
    if (s.auth === 'auth' && !s.allowAccessKeys) s.auth = 'temp';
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
        // The roles list is not restored (no in-memory token), so the picker
        // stays hidden until the next sign-in.
        state.oidc.selectedArn = blob.selectedArn || null;
    }

    awsState.update({ region: s.region, credentials: s.cred });
    if (!_skewCorrected) {
        await correctClockSkew(s.bucket);
        _skewCorrected = true;
    }
    await refresh();

    // The expiry guard above can pass while the credentials are already
    // rejected server-side (clock skew, or a blob stored without an expiry).
    // Then refresh() leaves an auth error: discard the stale session and fall
    // back to Settings instead of an error screen.
    if (isAuthError(state.view.error)) {
        clearSession();
        discardRestoredSession();
        return false;
    }
    return true;
}

// The credentials themselves are invalid or expired. AccessDenied is not here:
// valid credentials lacking a permission must not discard the session.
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

// Roll back a failed restore so the app boots into Settings (App.mounted opens
// it when view.active is false). Region, bucket and buckets are kept.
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
                if (s.delimiter === '' && isfolder(value.Key)) continue; // flat view: real objects only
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
