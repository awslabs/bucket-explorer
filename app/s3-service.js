// Copyright 2018-2025 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Framework-agnostic S3 service layer, extracted from the original
// explorer.js so it can be reused by the Vue 3 UI. Contains:
//   - pure path/format helpers
//   - the awsState wrapper (region + credentials -> per-call SDK clients)
//   - thin promise-based wrappers around the S3/STS/IAM operations the UI uses
//
// Depends only on the global window.AwsSdk (the bundled AWS SDK v3) and
// window.moment. No Vue, jQuery, or Angular in here.

const { S3, IAM, STS, LibStorage, S3Presigner } = window.AwsSdk;

// ---------------------------------------------------------------------------
// Constants and pure helpers
// ---------------------------------------------------------------------------

export const mapStorage = {
    STANDARD: 'Standard',
    STANDARD_IA: 'Standard IA',
    ONEZONE_IA: 'One Zone-IA',
    REDUCED_REDUNDANCY: 'Reduced Redundancy',
    GLACIER: 'Glacier',
    INTELLIGENT_TIERING: 'Intelligent Tiering',
    DEEP_ARCHIVE: 'Deep Archive',
};

export function bytesToSize(bytes) {
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    if (bytes === 0) return '0 Bytes';
    const ii = parseInt(Math.floor(Math.log(bytes) / Math.log(1024)), 10);
    return `${Math.round(bytes / (1024 ** ii), 2)} ${sizes[ii]}`;
}

export function fullpath2filename(path) {
    return path.replace(/^.*[\\/]/, '');
}

export function fullpath2pathname(path) {
    const index = path.lastIndexOf('/');
    return (index === -1) ? '/' : path.substring(0, index + 1);
}

export function prefix2folder(prefix) {
    const parts = prefix.split('/');
    return `${parts[parts.length - 2]}/`;
}

export function prefix2parentfolder(prefix) {
    const parts = prefix.split('/');
    parts.splice(parts.length - 2, 1);
    return parts.join('/');
}

export function isfolder(path) {
    return path.endsWith('/');
}

export function stripLeadTrailSlash(s) {
    return s.replace(/^\/+/g, '').replace(/\/+$/g, '');
}

// Virtual-hosted-style URL, ex: https://mybucket1.s3.amazonaws.com/key
export function object2hrefvirt(bucket, key) {
    const enckey = key.split('/').map(x => encodeURIComponent(x)).join('/');
    return `${document.location.protocol}//${bucket}.s3.amazonaws.com/${enckey}`;
}

// ---------------------------------------------------------------------------
// AWS state: owns region + credentials, mints per-call clients
// ---------------------------------------------------------------------------

const ANON_CRED = { accessKeyId: 'anonymous', secretAccessKey: 'anonymous' };

let _region = 'us-east-1';
let _credentials = null; // null => anonymous
let _systemClockOffset = 0;

function buildClientConfig() {
    const cfg = { region: _region || 'us-east-1', systemClockOffset: _systemClockOffset };
    if (_credentials && _credentials.accessKeyId) {
        cfg.credentials = _credentials;
        return { cfg, anonymous: false };
    }
    cfg.credentials = ANON_CRED;
    return { cfg, anonymous: true };
}

function attachAnonMiddleware(client) {
    // v3 has no makeUnauthenticatedRequest. To talk to public buckets we feed
    // placeholder credentials (so the signer is satisfied) then strip the
    // Authorization header in a finalize-step middleware before sending.
    client.middlewareStack.add(
        (next) => async (args) => {
            if (args.request && args.request.headers) {
                delete args.request.headers.authorization;
                delete args.request.headers.Authorization;
            }
            return next(args);
        },
        { step: 'finalizeRequest', name: 'stripAuthHeader' },
    );
}

export const awsState = {
    update({ region, credentials } = {}) {
        if (region !== undefined) _region = region || 'us-east-1';
        if (credentials !== undefined) {
            _credentials = (credentials && credentials.accessKeyId) ? credentials : null;
        }
    },
    setSystemClockOffset(offset) { _systemClockOffset = offset; },
    getRegion() { return _region; },
    isAnonymous() { return _credentials === null; },
    s3() {
        const { cfg, anonymous } = buildClientConfig();
        // The AWS SDK (>= late-2024 releases) defaults to adding CRC32
        // request checksums (requestChecksumCalculation = WHEN_SUPPORTED).
        // For browser multipart uploads via lib-storage this produces an
        // "InvalidRequest: ... checksum for each part ... was missing"
        // error from S3. Reverting to WHEN_REQUIRED disables the default
        // per-part checksum and restores working multipart uploads.
        cfg.requestChecksumCalculation = 'WHEN_REQUIRED';
        cfg.responseChecksumValidation = 'WHEN_REQUIRED';
        const client = new S3.S3Client(cfg);
        if (anonymous) attachAnonMiddleware(client);
        return client;
    },
    iam() {
        const { cfg } = buildClientConfig();
        return new IAM.IAMClient(cfg);
    },
    sts() {
        const { cfg } = buildClientConfig();
        return new STS.STSClient(cfg);
    },
};

// Normalize a v3 error to also carry v2-style .code / .statusCode, so callers
// can check either shape.
export function normalizeAwsError(err) {
    if (!err) return err;
    if (!err.code && err.name) err.code = err.name;
    if (!err.statusCode && err.$metadata) err.statusCode = err.$metadata.httpStatusCode;
    return err;
}

// ---------------------------------------------------------------------------
// S3 operations (promise-based)
// ---------------------------------------------------------------------------

// List one page. Returns the raw v3 response (Contents/CommonPrefixes/etc.).
export async function listObjectsPage({ Bucket, Prefix, Delimiter, Marker }) {
    const s3 = awsState.s3();
    return s3.send(new S3.ListObjectsCommand({ Bucket, Prefix, Delimiter, Marker }));
}

// Correct clock skew by reading the Date header from a HeadBucket response.
// Needed so pre-signed URLs are not immediately expired.
export async function correctClockSkew(Bucket) {
    const s3 = awsState.s3();
    let dateHeader;
    s3.middlewareStack.add(
        (next) => async (args) => {
            const result = await next(args);
            const headers = result && result.response && result.response.headers;
            if (headers) dateHeader = headers.date || headers.Date;
            return result;
        },
        { step: 'deserialize', name: 'captureDateHeader' },
    );
    try {
        await s3.send(new S3.HeadBucketCommand({ Bucket }));
        if (dateHeader) {
            awsState.setSystemClockOffset(new Date() - Date.parse(dateHeader));
        }
    } catch (err) {
        // Non-fatal; presigned URLs may be slightly off if the clock is skewed.
        normalizeAwsError(err);
    }
}

// Build a pre-signed GET URL for downloading a private object.
export async function getSignedDownloadUrl(Bucket, Key, expiresIn = 15) {
    const s3 = awsState.s3();
    return S3Presigner.getSignedUrl(s3, new S3.GetObjectCommand({ Bucket, Key }), { expiresIn });
}

// Bucket info: policy + CORS (each may legitimately not exist).
export async function getBucketPolicy(Bucket) {
    const s3 = awsState.s3();
    return s3.send(new S3.GetBucketPolicyCommand({ Bucket }));
}

export async function getBucketCors(Bucket) {
    const s3 = awsState.s3();
    return s3.send(new S3.GetBucketCorsCommand({ Bucket }));
}

// MFA: list devices then exchange for STS session credentials.
export async function getMfaSessionCredentials({ tokenCode, durationSeconds = 3600 }) {
    const iam = awsState.iam();
    const devices = await iam.send(new IAM.ListMFADevicesCommand({}));
    const serial = devices.MFADevices[0].SerialNumber;
    const sts = awsState.sts();
    const out = await sts.send(new STS.GetSessionTokenCommand({
        DurationSeconds: durationSeconds,
        SerialNumber: serial,
        TokenCode: tokenCode,
    }));
    return {
        accessKeyId: out.Credentials.AccessKeyId,
        secretAccessKey: out.Credentials.SecretAccessKey,
        sessionToken: out.Credentials.SessionToken,
    };
}

// OIDC: exchange a web identity token for temporary credentials.
export async function assumeRoleWithWebIdentity({ roleArn, webIdentityToken, sessionName, durationSeconds = 3600 }) {
    const sts = awsState.sts();
    const out = await sts.send(new STS.AssumeRoleWithWebIdentityCommand({
        RoleArn: roleArn,
        RoleSessionName: (sessionName || `s3-explorer-${Date.now()}`).slice(0, 64),
        WebIdentityToken: webIdentityToken,
        DurationSeconds: durationSeconds,
    }));
    return out.Credentials;
}

// Create a folder (zero-byte object with trailing slash). Resolves to:
//   'created' | 'exists' | throws on error
export async function createFolder(Bucket, Key) {
    const s3 = awsState.s3();
    try {
        await s3.send(new S3.HeadObjectCommand({ Bucket, Key }));
        return 'exists';
    } catch (rawErr) {
        const err = normalizeAwsError(rawErr);
        const notFound = err.code === 'NotFound' || err.name === 'NotFound' || err.statusCode === 404;
        if (!notFound) throw err;
    }
    await s3.send(new S3.PutObjectCommand({ Bucket, Key }));
    return 'created';
}

// ---------------------------------------------------------------------------
// Upload (multipart via lib-storage)
// ---------------------------------------------------------------------------

// Start an upload. Returns { done, abort } where `done` is the lib-storage
// promise and `abort()` cancels it. `onProgress(loaded, total)` is called as
// bytes flow.
export function uploadFile({ Bucket, Key, Body, ContentType, onProgress }) {
    const s3 = awsState.s3();
    const upload = new LibStorage.Upload({
        client: s3,
        params: { Bucket, Key, Body, ContentType },
    });
    if (onProgress) {
        upload.on('httpUploadProgress', (evt) => {
            onProgress(evt.loaded || 0, evt.total || 0);
        });
    }
    return {
        done: upload.done(),
        abort: () => upload.abort(),
    };
}

// ---------------------------------------------------------------------------
// Delete (batched, paginated, with exponential-backoff retry)
// ---------------------------------------------------------------------------

const DELETE_BATCH_SIZE = 1000; // S3 DeleteObjects hard limit

async function s3CallWithRetry(CommandCtor, params, maxRetries = 5) {
    const s3 = awsState.s3();
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            // eslint-disable-next-line no-await-in-loop
            return await s3.send(new CommandCtor(params));
        } catch (rawErr) {
            const err = normalizeAwsError(rawErr);
            const code = err.code || err.name;
            const status = err.statusCode || (err.$metadata && err.$metadata.httpStatusCode);
            const retryable = err.retryable
                || code === 'SlowDown' || code === 'Throttling' || code === 'ThrottlingException'
                || code === 'ServiceUnavailable' || status === 503 || status === 429;
            if (retryable && attempt < maxRetries) {
                const delay = (2 ** attempt) * 1000 + Math.random() * 1000;
                // eslint-disable-next-line no-await-in-loop
                await new Promise((r) => { setTimeout(r, delay); });
            } else {
                throw err;
            }
        }
    }
    return undefined;
}

async function deleteBatch(Bucket, keys) {
    const result = await s3CallWithRetry(S3.DeleteObjectsCommand, {
        Bucket,
        Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
    });
    const errors = (result && result.Errors) ? result.Errors.length : 0;
    return keys.length - errors;
}

// Stream a folder prefix: list one page (<=1000) and delete it before listing
// the next, so we never hold more than a page of keys in memory.
async function listAndDeletePrefix(Bucket, Prefix, onProgress, runningTotal) {
    let ContinuationToken;
    let deleted = 0;
    do {
        // eslint-disable-next-line no-await-in-loop
        const data = await s3CallWithRetry(S3.ListObjectsV2Command, {
            Bucket, Prefix, MaxKeys: DELETE_BATCH_SIZE, ContinuationToken,
        });
        const keys = (data.Contents || []).map((o) => o.Key);
        ContinuationToken = data.IsTruncated ? data.NextContinuationToken : undefined;
        if (keys.length === 0) break;
        // eslint-disable-next-line no-await-in-loop
        deleted += await deleteBatch(Bucket, keys);
        if (onProgress) onProgress(runningTotal + deleted);
    } while (ContinuationToken);
    return deleted;
}

// Delete a list of objects/folders. `objects` is an array of { key, isFolder }.
// `delimiter` ('/' or '') decides whether folder entries are expanded.
// `onProgress(total)` reports cumulative deleted count.
// Returns the total number of keys deleted.
export async function deleteObjects({ Bucket, objects, delimiter, onProgress }) {
    let total = 0;
    const pending = [];
    const seen = new Set();

    async function flush() {
        if (pending.length === 0) return;
        const batch = pending.splice(0, pending.length);
        total += await deleteBatch(Bucket, batch);
        if (onProgress) onProgress(total);
    }

    for (const obj of objects) {
        const key = obj.key;
        if (isfolder(key) && delimiter) {
            // Flush buffered individual keys first to keep progress coherent.
            // eslint-disable-next-line no-await-in-loop
            await flush();
            // eslint-disable-next-line no-await-in-loop
            total += await listAndDeletePrefix(Bucket, key, onProgress, total);
        } else if (!seen.has(key)) {
            seen.add(key);
            pending.push(key);
            if (pending.length >= DELETE_BATCH_SIZE) {
                // eslint-disable-next-line no-await-in-loop
                await flush();
            }
        }
    }
    await flush();
    return total;
}
