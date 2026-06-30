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
    assumeRoleWithWebIdentity,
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
    },

    // OIDC sign-in transient state.
    oidc: { busy: false, signedIn: false, error: null, expiresAt: null },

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
        if (cfg.aws.region && !state.settings.region) {
            state.settings.region = cfg.aws.region;
        }
    } catch {
        // No config.json -> OIDC option stays hidden, app works as before.
    }
}

export async function signInWithOidc() {
    if (!state.oidcConfig) {
        state.oidc.error = 'OIDC is not configured (config.json missing).';
        return;
    }
    state.oidc = { busy: true, signedIn: false, error: null, expiresAt: null };
    try {
        const cfg = state.oidcConfig;
        const redirectUri = `${window.location.origin}${window.location.pathname.replace(/[^/]*$/, '')}callback.html`;
        const tokens = await window.OidcClient.signInPopup({
            authorizeUrl: cfg.idp.authorizeUrl,
            tokenUrl: cfg.idp.tokenUrl,
            clientId: cfg.idp.clientId,
            redirectUri,
            scope: cfg.idp.scope || 'openid',
        });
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
    } catch (err) {
        const ne = normalizeAwsError(err);
        state.oidc = { busy: false, signedIn: false, error: ne.message || String(ne), expiresAt: null };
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
    let credentials;
    if (s.auth === 'auth' && s.mfa.use === 'yes') {
        credentials = await getMfaSessionCredentials({ tokenCode: s.mfa.code });
    } else {
        credentials = {
            accessKeyId: s.cred.accessKeyId,
            secretAccessKey: s.cred.secretAccessKey,
            ...(s.cred.sessionToken ? { sessionToken: s.cred.sessionToken } : {}),
        };
    }

    awsState.update({ region: s.region, credentials });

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
    state.oidc = { busy: false, signedIn: false, error: null, expiresAt: null };
    state.view.active = false;
    state.view.objects = [];
    state.view.objectCount = 0;
    state.view.selected = [];
    state.view.bucket = null;
    state.view.prefix = '';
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
    }
}
