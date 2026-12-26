// Copyright 2018-2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Framework-agnostic S3 service layer: path/format helpers, the awsState
// wrapper (region + credentials -> a fresh SDK client per call) and promise
// wrappers around the S3/STS/IAM/Cognito calls the UI makes. Depends only on
// the global window.AwsSdk; no Vue.

const { S3, IAM, STS, LibStorage, S3Presigner, CognitoIdentity } = window.AwsSdk;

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

// ---------------------------------------------------------------------------
// AWS state: region + credentials -> a fresh client per call
// ---------------------------------------------------------------------------
// There is no anonymous mode: every client carries real credentials.

let _region = 'us-east-1';
let _credentials = null;
let _systemClockOffset = 0;

function buildClientConfig() {
    const cfg = { region: _region || 'us-east-1', systemClockOffset: _systemClockOffset };
    if (_credentials && _credentials.accessKeyId) {
        cfg.credentials = _credentials;
    }
    return cfg;
}

// Every S3 client (the session's and probeBucket()'s throwaway one) is built
// here, so they differ only in region and credentials.
function makeS3Client(cfg) {
    // Newer SDKs default to CRC32 request checksums (WHEN_SUPPORTED), which
    // breaks browser multipart uploads unless the bucket's CORS also allows
    // x-amz-checksum-crc32. WHEN_REQUIRED keeps uploads working.
    cfg.requestChecksumCalculation = 'WHEN_REQUIRED';
    cfg.responseChecksumValidation = 'WHEN_REQUIRED';
    return new S3.S3Client(cfg);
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
    s3() {
        return makeS3Client(buildClientConfig());
    },
    iam() {
        return new IAM.IAMClient(buildClientConfig());
    },
    sts() {
        return new STS.STSClient(buildClientConfig());
    },
};

// Add v2-style .code / .statusCode to a v3 error so callers can check either.
export function normalizeAwsError(err) {
    if (!err) return err;
    if (!err.code && err.name) err.code = err.name;
    if (!err.statusCode && err.$metadata) err.statusCode = err.$metadata.httpStatusCode;
    return err;
}

// ---------------------------------------------------------------------------
// S3 operations (promise-based)
// ---------------------------------------------------------------------------

// One page of a listing; returns the raw v3 response.
export async function listObjectsPage({ Bucket, Prefix, Delimiter, Marker }) {
    const s3 = awsState.s3();
    return s3.send(new S3.ListObjectsCommand({ Bucket, Prefix, Delimiter, Marker }));
}

// Read the Date header off a HeadBucket so pre-signed URLs are not born expired.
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
        // Non-fatal: a skewed clock only shortens pre-signed URLs.
        normalizeAwsError(err);
    }
}

// ---------------------------------------------------------------------------
// Bucket check (the Settings dialog's line under the bucket field)
// ---------------------------------------------------------------------------
// S3 sends the CORS header from the BUCKET's own configuration, and the
// browser hides any response without it. So a 200 or a readable 403 proves
// the bucket exists, while a missing bucket (404), the wrong region (301) and
// a bucket with no CORS rule for this origin all reach JS as a bare TypeError.
// Those three cannot be told apart: the result is "unreachable", never "does
// not exist" -- and Open bucket would fail in all three anyway.

// General purpose bucket naming rules, checked locally.
// https://docs.aws.amazon.com/AmazonS3/latest/userguide/bucketnamingrules.html
const RESERVED_BUCKET_PREFIXES = ['xn--', 'sthree-', 'amzn-s3-demo-'];
const RESERVED_BUCKET_SUFFIXES = ['-s3alias', '--ol-s3', '.mrap', '--x-s3', '--table-s3'];

// null when valid (or empty), else a reason that reads after
// "Not a valid bucket name: ".
export function bucketNameProblem(name) {
    const n = String(name ?? '');
    if (!n) return null;
    if (n.length < 3 || n.length > 63) return 'it must be 3 to 63 characters long';
    if (/[A-Z]/.test(n)) return 'it must be lowercase';
    if (/[^a-z0-9.-]/.test(n)) return 'only lowercase letters, digits, dots and hyphens are allowed';
    if (!/^[a-z0-9]/.test(n) || !/[a-z0-9]$/.test(n)) return 'it must start and end with a letter or digit';
    if (n.includes('..')) return 'it must not contain two dots in a row';
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(n)) return 'it must not look like an IP address';
    const prefix = RESERVED_BUCKET_PREFIXES.find((p) => n.startsWith(p));
    if (prefix) return `the prefix "${prefix}" is reserved`;
    const suffix = RESERVED_BUCKET_SUFFIXES.find((s) => n.endsWith(s));
    if (suffix) return `the suffix "${suffix}" is reserved`;
    return null;
}

// A readable 4xx proves the bucket exists: its CORS made it readable.
const REFUSED_CODES = new Set([
    'AccessDenied', 'AllAccessDisabled', 'InvalidAccessKeyId', 'SignatureDoesNotMatch',
    'ExpiredToken', 'InvalidToken', 'TokenRefreshRequired', 'RequestTimeTooSkewed',
]);
const WRONG_REGION_CODES = new Set(['PermanentRedirect', 'AuthorizationHeaderMalformed']);

// Check a bucket with the Settings form's not-yet-applied credentials, through
// a throwaway client (awsState is never touched). One request, no retries: the
// same ListObjects Open bucket starts with (same prefix/delimiter, one key), so
// a prefix-scoped policy answers the same here.
//
// Resolves to { state, code }: ok | refused (code says why) | unreachable
// (nothing readable came back) | missing | wrong-region | invalid-name | error
// | cancelled (ignore the result) | skipped (no credentials: nothing is sent
// unsigned). missing and wrong-region cannot reach JS through CORS today; kept
// so the mapping is complete.
export async function probeBucket({ bucket, region, credentials, prefix = '', delimiter = '', signal } = {}) {
    if (!credentials || !credentials.accessKeyId || !credentials.secretAccessKey) {
        return { state: 'skipped', code: '' };
    }
    const creds = {
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey,
        ...(credentials.sessionToken ? { sessionToken: credentials.sessionToken } : {}),
    };
    const s3 = makeS3Client({
        region: region || 'us-east-1',
        credentials: creds,
        systemClockOffset: _systemClockOffset,
        maxAttempts: 1,
    });
    const input = { Bucket: bucket, MaxKeys: 1 };
    if (prefix) input.Prefix = prefix;
    if (delimiter) input.Delimiter = delimiter;
    try {
        await s3.send(new S3.ListObjectsCommand(input), { abortSignal: signal });
        if (signal && signal.aborted) return { state: 'cancelled', code: '' };
        return { state: 'ok', code: '' };
    } catch (rawErr) {
        if (signal && signal.aborted) return { state: 'cancelled', code: '' };
        const err = normalizeAwsError(rawErr) || {};
        const code = err.code || err.name || '';
        if (code === 'AbortError') return { state: 'cancelled', code: '' };
        const status = err.$metadata && err.$metadata.httpStatusCode;
        // No HTTP status: the browser hid the response (CORS) or it never completed.
        if (!status) return { state: 'unreachable', code: '' };
        if (code === 'NoSuchBucket' || status === 404) return { state: 'missing', code };
        if (WRONG_REGION_CODES.has(code) || status === 301) return { state: 'wrong-region', code };
        if (code === 'InvalidBucketName') return { state: 'invalid-name', code };
        if (REFUSED_CODES.has(code) || status === 403) return { state: 'refused', code };
        return { state: 'error', code };
    }
}

// Pre-signed GET lifetimes, one per path. A pre-signed URL is a bearer
// credential: anyone holding it reads the object until it expires. The
// lifetime bounds when a request may START, not how long it may take (a
// browser's retry after a dropped connection is a new request). Validity is
// computed from the client clock plus systemClockOffset, so residual skew eats
// into these windows; that is why nothing goes below 15 s. They are ceilings:
// a URL dies with the temporary credentials that signed it.
export const PRESIGN_TTL = Object.freeze({
    // Click-to-open: window.open fires right after the await.
    open: 15,
    // Streamed download: fetch()ed immediately.
    stream: 60,
    // Native download: the browser owns the transfer and may re-issue the URL
    // (queued start, pause/resume, retry).
    attachment: 60,
});

// S3's wording for an expired signature, which is a 403 like a real denial.
const EXPIRED_SIGNATURE = /Request has expired|ExpiredToken|token has expired/i;

// Pre-signed GET. attachmentFilename forces Content-Disposition: attachment,
// which the cross-origin native download needs (the anchor's download
// attribute is ignored there).
export async function getSignedDownloadUrl(Bucket, Key, expiresIn = PRESIGN_TTL.open, { attachmentFilename } = {}) {
    const params = { Bucket, Key };
    if (attachmentFilename) {
        params.ResponseContentDisposition = `attachment; filename="${quoteFilename(attachmentFilename)}"`;
    }
    return presignGet(params, expiresIn);
}

// Click-to-open renders the response in a new tab, so the Content-Type decides
// whether it is displayed or executed. Only types with no script surface are
// shown inline; markup is pinned to text/plain so it renders as source;
// everything else downloads.
const TEXT = 'text/plain; charset=utf-8';
export const INLINE_TYPES = Object.freeze({
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp',
    pdf: 'application/pdf',
    // Text, including markup shown as source. The charset is pinned too.
    txt: TEXT, log: TEXT, csv: TEXT, tsv: TEXT, json: TEXT, md: TEXT,
    yaml: TEXT, yml: TEXT, toml: TEXT, ini: TEXT, conf: TEXT, cfg: TEXT,
    sh: TEXT, py: TEXT, js: TEXT, mjs: TEXT, css: TEXT, sql: TEXT,
    html: TEXT, htm: TEXT, xhtml: TEXT, svg: TEXT, xml: TEXT, pem: TEXT, crt: TEXT,
});

// Inline Content-Type for a key, or null to force a download. Only the LAST
// extension counts, case-insensitively: some-file.jpg.html.png is image/png.
export function inlineContentType(Key) {
    const name = key2filename(Key);
    const dot = name.lastIndexOf('.');
    if (dot < 0) return null;
    return INLINE_TYPES[name.slice(dot + 1).toLowerCase()] || null;
}

export async function getSignedOpenUrl(Bucket, Key, expiresIn = PRESIGN_TTL.open) {
    throwIfNotRequestable(Key);
    const filename = quoteFilename(key2filename(Key));
    const type = inlineContentType(Key);
    const params = { Bucket, Key };
    if (type) {
        params.ResponseContentType = type;
        params.ResponseContentDisposition = `inline; filename="${filename}"`;
    } else {
        params.ResponseContentDisposition = `attachment; filename="${filename}"`;
    }
    return presignGet(params, expiresIn);
}

// A double quote inside filename="..." would break out of the parameter.
function quoteFilename(name) {
    return name.replace(/"/g, '');
}

function presignGet(params, expiresIn) {
    const s3 = awsState.s3();
    return S3Presigner.getSignedUrl(s3, new S3.GetObjectCommand(params), { expiresIn });
}

// ---------------------------------------------------------------------------
// Object URLs (pure, no request)
// ---------------------------------------------------------------------------

// Percent-encode a key per segment, like the SDK's extendedEncodeURIComponent
// (also escapes ! ' ( ) *).
export function encodeKeyForUrl(key) {
    return String(key)
        .split('/')
        .map((seg) => encodeURIComponent(seg).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
        .join('/');
}

// Regional S3 endpoint host; China regions take the .com.cn suffix.
export function s3EndpointHost(region) {
    const r = region || 'us-east-1';
    return String(r).startsWith('cn-') ? `s3.${r}.amazonaws.com.cn` : `s3.${r}.amazonaws.com`;
}

// Public https URL of an object. Dotted bucket names use path-style (the
// virtual-hosted TLS wildcard fails); region defaults to the session region.
export function objectUrl(bucket, key, region = awsState.getRegion()) {
    const host = s3EndpointHost(region);
    const encodedKey = encodeKeyForUrl(key);
    return String(bucket).includes('.')
        ? `https://${host}/${bucket}/${encodedKey}`
        : `https://${bucket}.${host}/${encodedKey}`;
}

// s3:// URI for a key; the key is left unencoded.
export function s3Uri(bucket, key) {
    return `s3://${bucket}/${key}`;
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

// Returns { status: 'Enabled' | 'Suspended' | 'Disabled' | 'Unknown', mfaDelete }.
// A bucket where versioning was never turned on has no Status -> 'Disabled'.
// 'Unknown' (permission denied) stays distinct from 'Disabled': a missing
// s3:GetBucketVersioning must neither block a delete the user may perform nor
// be reported as "versioning off".
export async function getBucketVersioning(Bucket) {
    try {
        const data = await s3CallWithRetry(S3.GetBucketVersioningCommand, { Bucket });
        const status = (data && data.Status) || 'Disabled';
        return {
            status: (status === 'Enabled' || status === 'Suspended') ? status : 'Disabled',
            mfaDelete: !!(data && data.MFADelete === 'Enabled'),
        };
    } catch (rawErr) {
        normalizeAwsError(rawErr);
        return { status: 'Unknown', mfaDelete: null };
    }
}

// MFA: the user's first MFA device + the code -> STS session credentials.
// Throwaway clients with the form's keys, so a refused code leaves awsState as it was.
export async function getMfaSessionCredentials({ tokenCode, durationSeconds = 3600, region, credentials }) {
    const cfg = { region: region || 'us-east-1', credentials, systemClockOffset: _systemClockOffset };
    const iam = new IAM.IAMClient({ ...cfg });
    const devices = await iam.send(new IAM.ListMFADevicesCommand({}));
    const device = (devices.MFADevices || [])[0];
    if (!device) throw new Error('No MFA device is registered for these access keys.');
    const serial = device.SerialNumber;
    const sts = new STS.STSClient({ ...cfg });
    const out = await sts.send(new STS.GetSessionTokenCommand({
        DurationSeconds: durationSeconds,
        SerialNumber: serial,
        TokenCode: tokenCode,
    }));
    return {
        accessKeyId: out.Credentials.AccessKeyId,
        secretAccessKey: out.Credentials.SecretAccessKey,
        sessionToken: out.Credentials.SessionToken,
        expiration: out.Credentials.Expiration || null,
    };
}

// Exchange the applied long-lived IAM keys for STS session credentials, so a
// persisted IAM-key login stores expiring credentials, never the raw keys.
// durationSeconds comes from config (STS accepts 900-129600 s); omitted ->
// the STS default.
export async function getSessionToken({ durationSeconds } = {}) {
    const sts = awsState.sts();
    const out = await sts.send(new STS.GetSessionTokenCommand(
        durationSeconds ? { DurationSeconds: durationSeconds } : {},
    ));
    return {
        accessKeyId: out.Credentials.AccessKeyId,
        secretAccessKey: out.Credentials.SecretAccessKey,
        sessionToken: out.Credentials.SessionToken,
        expiration: out.Credentials.Expiration || null,
    };
}

// OIDC: exchange a web identity token for temporary credentials.
export async function assumeRoleWithWebIdentity({ roleArn, webIdentityToken, sessionName, durationSeconds = 3600 }) {
    const sts = awsState.sts();
    // STS allows only [\w+=,.@-] in a session name, and Auth0 subs contain '|'.
    const name = String(sessionName || '').replace(/[^\w+=,.@-]/g, '_').slice(0, 64);
    const out = await sts.send(new STS.AssumeRoleWithWebIdentityCommand({
        RoleArn: roleArn,
        RoleSessionName: name.length >= 2 ? name : `s3-explorer-${Date.now()}`,
        WebIdentityToken: webIdentityToken,
        DurationSeconds: durationSeconds,
    }));
    return out.Credentials;
}

// Role-selection mode: id_token -> temporary credentials through a Cognito
// Identity Pool (enhanced flow). Cognito validates customRoleArn against the
// token's cognito:roles, so the pick is enforced server-side. Builds its own
// client rather than using awsState: the pool lives in its own region, and
// GetId / GetCredentialsForIdentity are authorized by the Logins token, not by
// static credentials. A cached identityId skips GetId when switching roles.
// Returns { identityId, credentials, expiration }.
export async function getIdentityPoolCredentials({
    identityPoolId, region, loginProviderKey, idToken, customRoleArn, identityId,
}) {
    if (!CognitoIdentity) {
        throw new Error('CognitoIdentity SDK client is not present in the bundle.');
    }
    const client = new CognitoIdentity.CognitoIdentityClient({ region: region || 'us-east-1' });
    const Logins = { [loginProviderKey]: idToken };

    let id = identityId;
    if (!id) {
        const idOut = await client.send(new CognitoIdentity.GetIdCommand({
            IdentityPoolId: identityPoolId,
            Logins,
        }));
        id = idOut.IdentityId;
    }

    const params = { IdentityId: id, Logins };
    if (customRoleArn) params.CustomRoleArn = customRoleArn;
    const out = await client.send(new CognitoIdentity.GetCredentialsForIdentityCommand(params));

    const c = out.Credentials || {};
    return {
        identityId: id,
        credentials: {
            accessKeyId: c.AccessKeyId,
            secretAccessKey: c.SecretKey,
            sessionToken: c.SessionToken,
        },
        expiration: c.Expiration || null,
    };
}

// A folder is a zero-byte object with a trailing slash. Resolves to
// 'created' | 'exists'.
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

// Returns { done, abort }: the lib-storage promise and its cancel.
// onProgress(loaded, total) fires as bytes flow.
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

                await new Promise((r) => { setTimeout(r, delay); });
            } else {
                throw err;
            }
        }
    }
    return undefined;
}

// Cancellation, shared by the delete and its preflight. A DeleteObjects batch
// already in flight cannot be recalled: "stopped" means no FURTHER objects are
// deleted.
function abortError(message) {
    const err = new Error(message);
    err.name = 'AbortError';
    return err;
}

function throwIfAborted(signal, message) {
    if (signal && signal.aborted) throw abortError(message);
}

async function deleteBatch(Bucket, keys) {
    const result = await s3CallWithRetry(S3.DeleteObjectsCommand, {
        Bucket,
        Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
    });
    const errors = (result && result.Errors) ? result.Errors.length : 0;
    return keys.length - errors;
}

// List one page (<=1000) and delete it before listing the next, so at most a
// page of keys is ever in memory.
async function listAndDeletePrefix(Bucket, Prefix, onProgress, runningTotal, signal) {
    let ContinuationToken;
    let deleted = 0;
    do {
        throwIfAborted(signal, 'Delete stopped');

        const data = await s3CallWithRetry(S3.ListObjectsV2Command, {
            Bucket, Prefix, MaxKeys: DELETE_BATCH_SIZE, ContinuationToken,
        });
        const keys = (data.Contents || []).map((o) => o.Key);
        ContinuationToken = data.IsTruncated ? data.NextContinuationToken : undefined;
        if (keys.length === 0) break;

        deleted += await deleteBatch(Bucket, keys);
        if (onProgress) onProgress(runningTotal + deleted);
    } while (ContinuationToken);
    return deleted;
}

// objects: [{ key, isFolder }]. With a delimiter, folder keys are expanded
// page by page; without one they are plain keys. onProgress(total) is
// cumulative. Returns the number of keys deleted.
export async function deleteObjects({
    Bucket, objects, delimiter, onProgress, signal,
}) {
    let total = 0;
    const pending = [];
    const seen = new Set();

    async function flush() {
        if (pending.length === 0) return;
        throwIfAborted(signal, 'Delete stopped');
        const batch = pending.splice(0, pending.length);
        total += await deleteBatch(Bucket, batch);
        if (onProgress) onProgress(total);
    }

    for (const obj of objects) {
        throwIfAborted(signal, 'Delete stopped');
        const key = obj.key;
        if (isfolder(key) && delimiter) {
            // Flush buffered individual keys first to keep progress coherent.

            await flush();

            total += await listAndDeletePrefix(Bucket, key, onProgress, total, signal);
        } else if (!seen.has(key)) {
            seen.add(key);
            pending.push(key);
            if (pending.length >= DELETE_BATCH_SIZE) {

                await flush();
            }
        }
    }
    await flush();
    return total;
}

// ---------------------------------------------------------------------------
// Delete preflight
// ---------------------------------------------------------------------------
// The Trash dialog only sees the selected rows, but one folder can expand to
// many objects. previewDelete() walks the same prefixes the delete would and
// reports the real count and size. Only counters are kept, never keys. The
// count is a snapshot: objects written afterwards are still deleted.

// Listing hundreds of thousands of keys costs time and requests; past the cap
// the count is a lower bound (capped: true).
export const DELETE_PREVIEW_CAP = 10000;

// A folder plus a row already inside it would be counted twice: keep only the
// outermost prefixes.
export function dedupeDeleteSelection(objects, delimiter) {
    const rows = (objects || []).filter((o) => o && typeof o.key === 'string' && o.key !== '');
    const prefixes = delimiter ? rows.filter((o) => isfolder(o.key)).map((o) => o.key) : [];
    const seen = new Set();
    const out = [];
    for (const row of rows) {
        const covered = prefixes.some((p) => row.key !== p && row.key.startsWith(p));
        if (!covered && !seen.has(row.key)) {
            seen.add(row.key);
            out.push(row);
        }
    }
    return out;
}

// Count what deleteObjects would remove. delimiter mirrors deleteObjects: in
// flat mode a folder key is one object. onProgress({ count, bytes, capped })
// fires per listed page; signal aborts between pages. Returns { rows, count,
// bytes, capped, rowCount }; a row with counted: false was left untraversed
// because the cap was already reached.
export async function previewDelete({
    Bucket, objects, delimiter, onProgress, signal, cap = DELETE_PREVIEW_CAP,
} = {}) {
    const selection = dedupeDeleteSelection(objects, delimiter);
    const rows = [];
    let count = 0;
    let bytes = 0;
    let capped = false;

    const report = () => {
        if (onProgress) onProgress({ count, bytes, capped });
    };
    const checkAborted = () => throwIfAborted(signal, 'Delete preview cancelled');

    for (const obj of selection) {
        checkAborted();
        const expanded = isfolder(obj.key) && !!delimiter;
        const row = {
            key: obj.key,
            isFolder: !!obj.isFolder,
            expanded,
            count: 0,
            bytes: 0,
            counted: true,
        };
        rows.push(row);

        if (!expanded) {
            // One key, no listing needed
            row.count = 1;
            row.bytes = obj.size || 0;
            count += 1;
            bytes += row.bytes;
            report();
        } else if (capped) {
            row.counted = false;
        } else {
            let ContinuationToken;
            do {
                checkAborted();

                const data = await s3CallWithRetry(S3.ListObjectsV2Command, {
                    Bucket, Prefix: obj.key, MaxKeys: DELETE_BATCH_SIZE, ContinuationToken,
                });
                const contents = data.Contents || [];
                let pageBytes = 0;
                for (const o of contents) pageBytes += o.Size || 0;
                row.count += contents.length;
                row.bytes += pageBytes;
                count += contents.length;
                bytes += pageBytes;
                ContinuationToken = data.IsTruncated ? data.NextContinuationToken : undefined;
                if (count >= cap) capped = true;
                report();
                if (capped) break;
            } while (ContinuationToken);
        }
    }

    return {
        rows, count, bytes, capped, rowCount: selection.length,
    };
}

// ---------------------------------------------------------------------------
// Download: Chromium streams each object to a user-chosen folder (File System
// Access API, in-app progress); other browsers get a native download per
// object through a pre-signed attachment URL. Both handle 30 GB files.
// ---------------------------------------------------------------------------

// True when the writable File System Access API exists (Chromium).
export function downloadSupportsFileSystem() {
    return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

// Every object under a prefix, folder placeholders skipped. Returns [{ key, size }].
export async function listAllUnderPrefix(Bucket, Prefix) {
    const out = [];
    let ContinuationToken;
    do {
        const data = await s3CallWithRetry(S3.ListObjectsV2Command, {
            Bucket, Prefix, ContinuationToken,
        });
        for (const o of (data.Contents || [])) {
            if (o.Key.endsWith('/')) continue; // folder placeholder
            out.push({ key: o.Key, size: o.Size });
        }
        ContinuationToken = data.IsTruncated ? data.NextContinuationToken : undefined;
    } while (ContinuationToken);
    return out;
}

// Flatten [{ key, isFolder, size }] into a deduplicated [{ key, size }],
// folders recursed.
export async function expandSelectionToObjects({ Bucket, objects }) {
    const result = [];
    const seen = new Set();
    const add = (key, size) => {
        if (seen.has(key)) return;
        seen.add(key);
        result.push({ key, size });
    };
    for (const obj of objects) {
        if (isfolder(obj.key)) {
            const found = await listAllUnderPrefix(Bucket, obj.key);
            for (const f of found) add(f.key, f.size);
        } else {
            add(obj.key, obj.size);
        }
    }
    return result;
}

// One filename for the native download: folder/sub/file.txt -> folder_sub_file.txt.
export function key2filename(key) {
    return key.replace(/\/+$/g, '').split('/').filter(Boolean).join('_') || 'download';
}

// The part of a key below the folder being browsed -- what the download writes
// locally. In photos/2026/, photos/2026/cat.png becomes cat.png; a selected
// sub-folder keeps trip/day1.jpg, so two selected folders cannot collide. The
// S3 request always uses the full key. A key outside the prefix (should not
// happen) keeps its full key rather than being guessed.
export function relativeKey(key, prefix) {
    const k = String(key);
    const p = String(prefix || '');
    if (!p || !k.startsWith(p)) return k;
    const rest = k.slice(p.length);
    return rest || k; // the key *is* the prefix (a placeholder): nothing to strip to
}

// Object keys as local paths (File System Access download). The user grants
// write access to ONE folder, and the keys -- chosen by whoever can PutObject
// -- steer every path under it. Structure below the browsed folder is kept
// (relativeKey() strips the rest) and every check runs on that relative path.
// Unsafe names are refused before anything is created; hidden entries (any
// dot-segment) and existing files are skipped unless the user opts in -- a new
// file in an existing hidden folder is the code-execution vector.
// createWritable() swaps the file in on close(), so an aborted transfer never
// truncates anything.

// Windows reserved device names, with or without an extension (CON, com1.txt).
// https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
// Every OS caps a name at 255 bytes; checked here so the row can say so
// instead of surfacing the browser's own error.
const MAX_SEGMENT_BYTES = 255;
const segmentBytes = new TextEncoder();

function codedError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
}

// 'a/b/c.txt' -> ['a', 'b', 'c.txt'], or throw code 'UnsafeKey'. Empty
// segments collapse; nothing else is changed -- a name we cannot write safely
// is refused, never renamed into something the user did not ask for.
export function keyToPathSegments(key) {
    const parts = String(key).split('/').filter(Boolean);
    const unsafe = (why) => codedError('UnsafeKey', `${key}: ${why}`);
    if (!parts.length) throw unsafe('no filename');
    for (const p of parts) {
        if (p === '.' || p === '..') throw unsafe('relative path segment');
        // Chromium validates names against a Windows-safe set on every OS (a
        // colon fails on macOS too) and answers with an opaque TypeError;
        // refusing here lets the row say why, before a folder is picked.
        // Backslash: a path separator on Windows.
        // eslint-disable-next-line no-control-regex
        if (/[\\<>:"|?*\x00-\x1f\x7f]/.test(p)) throw unsafe('character the file system does not allow');
        // Windows strips a trailing dot or space: "package.json." would write package.json.
        if (/[. ]$/.test(p)) throw unsafe('trailing dot or space');
        if (WINDOWS_RESERVED.test(p)) throw unsafe('reserved device name');
        if (segmentBytes.encode(p).length > MAX_SEGMENT_BYTES) throw unsafe('segment longer than 255 bytes');
    }
    return parts;
}

// Any dot-segment at any depth: '.env', and 'proj/.git/hooks/pre-push'.
export function isHiddenPath(segments) {
    return segments.some((s) => s.startsWith('.'));
}

// Browsers resolve '.' and '..' segments away before sending (%2E%2E too), so
// the path S3 sees differs from the signed one and it answers 403
// SignatureDoesNotMatch -- a raw XML page. Such a key is unreachable from
// window.open, fetch and the download anchor alike; say so instead of sending
// the user there. (The same URL works with `curl --path-as-is`.)
export function keyRequestableInBrowser(Key) {
    return !String(Key).split('/').some((s) => s === '.' || s === '..');
}

function throwIfNotRequestable(Key) {
    if (keyRequestableInBrowser(Key)) return;
    throw codedError('UnrequestableKey', `${Key}: a browser cannot request this name (it contains "." or "..")`);
}

// From the key alone, so the list can flag rows before a folder is picked:
// null when it will be saved, else 'UnsafeKey' | 'Hidden'. 'Exists' needs the
// folder to look in.
export function classifyDownloadKey(key, { includeHidden = false } = {}) {
    let parts;
    try {
        parts = keyToPathSegments(key);
    } catch (err) {
        return err.code || 'UnsafeKey';
    }
    if (!includeHidden && isHiddenPath(parts)) return 'Hidden';
    return null;
}

// Create the key's folders inside the picked directory and open the file for
// writing. Throws with err.code before touching the disk: 'UnsafeKey' (never
// written), 'Hidden' (unless includeHidden), 'Exists' (unless replaceExisting).
// A name taken by the wrong kind of entry surfaces as the browser's
// TypeMismatchError; the local file is left alone either way.
export async function openWritableForKey(dirHandle, key, { replaceExisting = false, includeHidden = false } = {}) {
    const parts = keyToPathSegments(key);
    if (!includeHidden && isHiddenPath(parts)) throw codedError('Hidden', `${key}: hidden file or folder`);
    const filename = parts.pop();
    let dir = dirHandle;
    for (const part of parts) {
        dir = await nameCheck(key, () => dir.getDirectoryHandle(part, { create: true }));
    }
    let existing = null;
    try {
        existing = await dir.getFileHandle(filename); // probe: no create
    } catch (err) {
        if (err && err.name === 'TypeError') throw nameRejected(key);
        if (!err || err.name !== 'NotFoundError') throw err;
    }
    if (existing && !replaceExisting) throw codedError('Exists', `${key}: already exists`);
    const fileHandle = existing || await nameCheck(key, () => dir.getFileHandle(filename, { create: true }));
    // keepExistingData defaults to false: a swap file, swapped in on close().
    return fileHandle.createWritable();
}

// The browser refuses a name our check let through with a bare TypeError; map
// it to the same UnsafeKey refusal. Narrow on purpose: TypeError also means
// "failed to fetch" elsewhere in the download.
function nameRejected(key) {
    return codedError('UnsafeKey', `${key}: the browser will not accept this name`);
}

async function nameCheck(key, call) {
    try {
        return await call();
    } catch (err) {
        if (err && err.name === 'TypeError') throw nameRejected(key);
        throw err;
    }
}

// Stream an object into a WritableStream with onProgress(loaded, total).
// pipeTo honours backpressure, so nothing is buffered and the object size is
// unbounded. signal cancels the transfer.
export async function streamObjectToWritable({
    Bucket, Key, size, writable, onProgress, signal, expiresIn = PRESIGN_TTL.stream,
}) {
    const url = await getSignedDownloadUrl(Bucket, Key, expiresIn);
    const resp = await fetch(url, { signal });
    if (!resp.ok) {
        // A 403 is either a real denial or an expired signature; S3's body says which.
        let detail = '';
        if (typeof resp.text === 'function') {
            try {
                detail = (await resp.text()).slice(0, 500);
            } catch {
                detail = ''; // unreadable body: fall back to the status
            }
        }
        const expired = resp.status === 403 && EXPIRED_SIGNATURE.test(detail);
        const err = new Error(expired
            ? 'Download link expired before the transfer started'
            : `Download failed (HTTP ${resp.status})`);
        err.statusCode = resp.status;
        if (expired) err.code = 'ExpiredPresign';
        throw err;
    }
    const total = (typeof size === 'number' && size) || Number(resp.headers.get('content-length')) || 0;
    let loaded = 0;
    const meter = new TransformStream({
        transform(chunk, controller) {
            loaded += chunk.byteLength;
            if (onProgress) onProgress(loaded, total);
            controller.enqueue(chunk);
        },
    });
    if (resp.body && resp.body.pipeThrough) {
        await resp.body.pipeThrough(meter).pipeTo(writable, { signal });
        return;
    }
    // No streaming body: write it in one go.
    const writer = writable.getWriter();
    const buf = new Uint8Array(await resp.arrayBuffer());
    await writer.write(buf);
    await writer.close();
    if (onProgress) onProgress(buf.length, buf.length || total);
}

// Browser-native download through a pre-signed attachment URL, for browsers
// without the File System Access API. Once the anchor is clicked the browser
// owns the transfer, so an expired link or an unrequestable key would land on
// an S3 error page the app never sees -- hence the up-front refusal. localKey
// names the file on disk (see relativeKey); the request always fetches Key.
export async function nativeDownloadObject(Bucket, Key, { expiresIn = PRESIGN_TTL.attachment, localKey = Key } = {}) {
    throwIfNotRequestable(Key);
    const filename = key2filename(localKey);
    const url = await getSignedDownloadUrl(Bucket, Key, expiresIn, { attachmentFilename: filename });
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
}
