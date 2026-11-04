// Copyright 2018-2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Framework-agnostic S3 service layer, extracted from the original
// explorer.js so it can be reused by the Vue 3 UI. Contains:
//   - pure path/format helpers
//   - the awsState wrapper (region + credentials -> per-call SDK clients)
//   - promise-based wrappers around the S3/STS/IAM operations the UI uses
//
// Depends only on the global window.AwsSdk (the bundled AWS SDK v3).
// No Vue, jQuery, or Angular present here.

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
// AWS state: owns region + credentials, completely new per-call clients
// ---------------------------------------------------------------------------
//
// Anonymous / public-bucket access has been removed: every client is built
// with real credentials (raw IAM keys, temporary session credentials, MFA
// session credentials, or OIDC-derived credentials).

let _region = 'us-east-1';
let _credentials = null; // null until the user provides/obtains credentials
let _systemClockOffset = 0;

function buildClientConfig() {
    const cfg = { region: _region || 'us-east-1', systemClockOffset: _systemClockOffset };
    if (_credentials && _credentials.accessKeyId) {
        cfg.credentials = _credentials;
    }
    return cfg;
}

// Every S3 client -- the session's (awsState.s3()) and the throwaway one
// probeBucket() builds from not-yet-applied form values -- goes through here,
// so the two can never differ in anything but region and credentials.
function makeS3Client(cfg) {
    // The AWS SDK (>= late-2024 releases) defaults to adding CRC32
    // request checksums (requestChecksumCalculation = WHEN_SUPPORTED).
    // For browser multipart uploads via lib-storage this produces an
    // "InvalidRequest: ... checksum for each part ... was missing"
    // error from S3. Reverting to WHEN_REQUIRED disables the default
    // per-part checksum and restores working multipart uploads.
    // UPDATE: It seems that the CRC32 request checksums need to have
    // header: x-amz-checksum-crc32 added to the CORS configuration of
    // the bucket. The code will be expanded to support both; WHEN_REQUIRED
    // and default CRC32 request checksums in the next releases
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

// ---------------------------------------------------------------------------
// Bucket check (the Settings dialog's status line under the bucket field)
// ---------------------------------------------------------------------------
//
// What a browser can and cannot learn about a bucket. S3 adds the CORS header
// (Access-Control-Allow-Origin) from the BUCKET's own CORS configuration, and
// the browser hides any response without it. So:
//   - exists, right region, CORS allows this origin -> 200 or a readable 403
//     (error code included), so "found" and "found, but refused" are certain;
//   - does not exist                -> S3 says 404, but with no bucket there is
//                                      no CORS config, so JS sees a TypeError;
//   - exists, wrong region          -> 301 without the CORS header -> TypeError;
//   - exists, no CORS for this site -> preflight refused             -> TypeError.
// The last three are indistinguishable from JS, so the result is "unreachable",
// never "does not exist". It is still the answer that matters: Open bucket
// cannot work in any of the three either.

// The general purpose bucket naming rules, checked locally (no request).
// https://docs.aws.amazon.com/AmazonS3/latest/userguide/bucketnamingrules.html
const RESERVED_BUCKET_PREFIXES = ['xn--', 'sthree-', 'amzn-s3-demo-'];
const RESERVED_BUCKET_SUFFIXES = ['-s3alias', '--ol-s3', '.mrap', '--x-s3', '--table-s3'];

// Returns null for a valid name (or an empty one: nothing to say yet), else a
// short reason that reads after "Not a valid bucket name: ".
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

// Error codes a readable 403 can carry. A readable 4xx proves the bucket
// exists: the CORS header that made it readable came from its configuration.
const REFUSED_CODES = new Set([
    'AccessDenied', 'AllAccessDisabled', 'InvalidAccessKeyId', 'SignatureDoesNotMatch',
    'ExpiredToken', 'InvalidToken', 'TokenRefreshRequired', 'RequestTimeTooSkewed',
]);
const WRONG_REGION_CODES = new Set(['PermanentRedirect', 'AuthorizationHeaderMalformed']);

// Check a bucket with credentials that are NOT applied yet (the Settings form).
// Builds a throwaway client, so awsState -- the session's region and
// credentials -- is never touched. Sends one request, exactly the call
// Open bucket starts with (ListObjects, the same prefix and delimiter, one key):
// a policy that only allows a prefix answers the same here as it will there.
// No retries, so a check costs one request and answers fast.
//
// Resolves to { state, code }:
//   ok            - the bucket answered (region and credentials are right)
//   refused       - it exists, but the credentials were refused; `code` says why
//   unreachable   - nothing readable came back (see the comment above)
//   missing       - S3 said NoSuchBucket in a readable form (not reachable via
//                   CORS today; kept so the mapping is complete)
//   wrong-region  - S3 named a different region in a readable form (likewise)
//   invalid-name  - S3 rejected the name
//   error         - anything else readable; `code` is S3's
//   cancelled     - the caller aborted (the result must be ignored)
//   skipped       - no credentials were given: nothing is ever sent unsigned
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
        // No HTTP status = the browser refused to show the response (CORS) or
        // the request never completed. See the block comment above.
        if (!status) return { state: 'unreachable', code: '' };
        if (code === 'NoSuchBucket' || status === 404) return { state: 'missing', code };
        if (WRONG_REGION_CODES.has(code) || status === 301) return { state: 'wrong-region', code };
        if (code === 'InvalidBucketName') return { state: 'invalid-name', code };
        if (REFUSED_CODES.has(code) || status === 403) return { state: 'refused', code };
        return { state: 'error', code };
    }
}

// Pre-signed GET lifetimes, one per path
//
// A pre-signed URL is a BEARER credential: anyone holding it can read the object
// with no AWS identity until it expires.
//
// This lifetime limits when a request may be STARTED, not how long the response may take.
// What fails after expiry is a NEW request -- including a browser's retry after
// a dropped connection.
//
// Floor: validity is computed from the client clock plus awsState's
// systemClockOffset, and correctClockSkew() runs once per sign-in and is
// non-fatal on failure (offset stays 0).
//
// Also note these are ceilings, not guarantees: a URL signed with temporary STS
// credentials is invalidated with those credentials expiration.
export const PRESIGN_TTL = Object.freeze({
    // Click-to-open in the object table: window.open fires right after the
    // await.
    open: 15,
    // Streamed download: presigned immediately before its own fetch().
    stream: 60,
    // Native anchor download: clicked in the same tick, but the browser owns the
    // transfer -- a queued start, or a pause, etc.. leads to expiration
    attachment: 60,
});

//
// Used to distinguish between real permission denied and expired credentials
const EXPIRED_SIGNATURE = /Request has expired|ExpiredToken|token has expired/i;

// Build a pre-signed GET URL. Pass `attachmentFilename` to have S3 return a
// Content-Disposition: attachment header, which forces the browser to download
// the object rather than opening it. Necessary for the cross-origin
// native-download path, where the `download` attribute is ignored.
export async function getSignedDownloadUrl(Bucket, Key, expiresIn = PRESIGN_TTL.open, { attachmentFilename } = {}) {
    const params = { Bucket, Key };
    if (attachmentFilename) {
        params.ResponseContentDisposition = `attachment; filename="${quoteFilename(attachmentFilename)}"`;
    }
    return presignGet(params, expiresIn);
}

// Click-to-open (object table). The browser renders this response in a new
// tab, so the Content-Type decides whether the content is displayed or
// executed.
//
// Only types with "no script surface" are shown inline; everything else
// triggers a download.
// "Markup formats" are mapped to text/plain so they render as source,
// inside "view-source" which acts like isolated sandbox
const TEXT = 'text/plain; charset=utf-8';
export const INLINE_TYPES = Object.freeze({

    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp',
    pdf: 'application/pdf',
    // Text, including markup shown as source.
    // Browsers should not convert text/plain to HTML and the charset
    // is pinned as well.
    txt: TEXT, log: TEXT, csv: TEXT, tsv: TEXT, json: TEXT, md: TEXT,
    yaml: TEXT, yml: TEXT, toml: TEXT, ini: TEXT, conf: TEXT, cfg: TEXT,
    sh: TEXT, py: TEXT, js: TEXT, mjs: TEXT, css: TEXT, sql: TEXT,
    html: TEXT, htm: TEXT, xhtml: TEXT, svg: TEXT, xml: TEXT, pem: TEXT, crt: TEXT,
    // Everythig else - bam!!! -> download
});

// Content type to serve or null when it must be downloaded (unknown or missing extension).
// Case-insensitive; and MOST IMPORTANT only the LAST extension counts
// If extensions are chained `some-file.jpg.html.png`, the file is served as image/png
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

// The filename= parameter is quoted; a double quote inside it could otherwise
// break out of the parameter.
function quoteFilename(name) {
    return name.replace(/"/g, '');
}

function presignGet(params, expiresIn) {
    const s3 = awsState.s3();
    return S3Presigner.getSignedUrl(s3, new S3.GetObjectCommand(params), { expiresIn });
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

// Gets the status of the versioning on the bucket
//
// Returns { status, mfaDelete }:
//   status    'Enabled' | 'Suspended' | 'Disabled' | 'Unknown'
//             GetBucketVersioning omits Status entirely on a bucket where
//             versioning was never turned on -> 'Disabled'.
//   mfaDelete true | false | null (null when the status is Unknown)
//
// s3:GetBucketVersioning is frequently not allowed for the user, and a denied permission
// must not block a delete the user is allowed to perform.
// Thi s is why 'Unknown' is deliberately distinct from 'Disabled' so that we don't report
// explicitely disabled status, where actually it could not be determined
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

// MFA: list devices then exchange for STS session credentials.
// To be thouroughly tested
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
        expiration: out.Credentials.Expiration || null,
    };
}

// Non-MFA STS session credentials: exchange the long-lived IAM keys currently
// applied to awsState for temporary session credentials via GetSessionToken.
// Persists an IAM-key login as short-lived, expiring credentials rather
// than writing the raw long-lived IAM credentials to the session storage.
// `durationSeconds` (from config, shared with the OIDC path) sets the lifetime;
// when omitted, STS applies its default. GetSessionToken accepts 900-129600 s.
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
    const out = await sts.send(new STS.AssumeRoleWithWebIdentityCommand({
        RoleArn: roleArn,
        RoleSessionName: (sessionName || `s3-explorer-${Date.now()}`).slice(0, 64),
        WebIdentityToken: webIdentityToken,
        DurationSeconds: durationSeconds,
    }));
    return out.Credentials;
}

// OIDC (role-selection mode): exchange an OIDC id_token for temporary
// credentials via a Cognito Identity Pool using the enhanced (server-side)
// flow. `customRoleArn` lets the caller pick one of the roles the user was
// granted; Cognito validates it against the token's cognito:roles claim and
// denies anything outside that set, so the choice is enforced server-side.
//
// This deliberately builds its own CognitoIdentityClient rather than going
// through awsState:
//   - it runs in the identity pool's region (not the S3 bucket region), and
//   - GetId / GetCredentialsForIdentity are unauthenticated (authorized by the
//     `Logins` token), so no static credentials are attached.
//
// Pass a cached `identityId` to skip the GetId round-trip when switching roles
// within the same sign-in. Returns { identityId, credentials, expiration }.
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

// Cancellation shared by the delete and its preflight.
// NOTE: DeleteObjects batch that is already in progress cannot be recalled,
// meaning "no FURTHER objects are deleted", not "nothing was deleted".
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

// Stream a folder prefix: list one page (<=1000) and delete it before listing
// the next, so we never hold more than a page of keys in memory.
// Helps the performance
async function listAndDeletePrefix(Bucket, Prefix, onProgress, runningTotal, signal) {
    let ContinuationToken;
    let deleted = 0;
    do {
        // stops the recursion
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

// Delete a list of objects/folders. `objects` is an array of { key, isFolder }.
// `delimiter` ('/' or '') decides whether folder entries are expanded.
// `onProgress(total)` reports cumulative deleted count.
// Returns the total number of keys deleted.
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
//
// The Trash modal can only show the rows the user selected, but one selected
// folder can expand to many objects
// previewDelete() goes through the same prefixes the actual delete would go through
// and reports the true object count and total size, so the UI can disclose the blast radius
// to the user before the user confirms.
//
// Only counters are accumulated, never keys. Because this could lead to browser memory exhaustion
//
// The count is a snapshot: objects written under a prefix after the preflight
// are still deleted.

// Counting stops here. The full LIST pass over hundred thousands of keys costs
// time and requests. `capped: true` means "this is a lower bound".
export const DELETE_PREVIEW_CAP = 10000;

// Overlapping selections -- a folder plus something already inside it -- would
// be counted twice, so keep only the outermost prefixes and drop any row it is already covered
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

// Count what a delete of would really remove.
//   objects   -- [{ key, isFolder, size }] as handed to deleteObjects
//   delimiter -- '/' or ''; mirrors deleteObjects' own expansion condition, so
//                in flat mode a folder key counts as the single object it is
//   onProgress({ count, bytes, capped }) -- called per listed page
//   signal    -- AbortSignal; rejects with an AbortError between pages
// Returns { rows, count, bytes, capped, rowCount } where each row is
// { key, isFolder, expanded, count, bytes, counted }; `counted: false` marks a
// prefix left untraversed because the cap was already reached.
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
// Download selected objects or folders
//   - Chromium based browsers (Chrome,Edge,Opera) use File System Access API
//     This streasm each object straight to a user-chosen directory with progress.
//     It works even for 30GB files - tested.
//   - Other browsers (Firefox/Safari): native browser download per object via
//     a pre-signed attachment URL.
//     Works for huge files as well (tested with 30GB), but progress shows in
//     the browser's own download UI, not in app itself.
// ---------------------------------------------------------------------------

// Return True when the writable File System Access API is available (Chromium).
// Used to determine between the native download mechanism or streamed download with custom progress bar.
export function downloadSupportsFileSystem() {
    return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

// Recursively lists every object under a selected prefix (no delimiter)
// It skips zero-byte folder keys (those ending in '/').
// Returns [{ key, size }], paginating with retry.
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

// Flatmap that sh*t - Kidding :)
// Expand a selection of { key, isFolder, size } rows into a flat and deduplicated
// list of objects { key, size }.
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

// Produce safe filename for the native-download
// path (folder/sub/file.txt -> folder_sub_file.txt).
export function key2filename(key) {
    return key.replace(/\/+$/g, '').split('/').filter(Boolean).join('_') || 'download';
}

// Browsing `photos/2026/`, `photos/2026/cat.png` becomes `cat.png`;
// selecting the folder `2026/` from `photos/` keeps `2026/cat.png`,
// so structure *under* the current folder survives and two
// selected folders will not/should not (probably) collide.
//
// The S3 request itself always uses the full key; only the local name changes.
// Anything that does not start with the prefix (should not happen for a
// selection made in that view) keeps its full key rather than being guessed.
export function relativeKey(key, prefix) {
    const k = String(key);
    const p = String(prefix || '');
    if (!p || !k.startsWith(p)) return k;
    const rest = k.slice(p.length);
    return rest || k; // the key *is* the prefix (a placeholder): nothing to strip to
}

// Object keys as local paths (the streaming/File System Access download path)
//
// On the FSA path the user grants read/write on ONE directory and the object
// keys then steer every path created under it -- and anyone with PutObject
// chooses the keys. The folder structure *below the folder being browsed* is
// retained on purpose (feature); the part above it is stripped first, see
// relativeKey(). Every check below runs on that relative path, which is the
// path that actually gets written.
//
//   - keyToPathSegments() validates the whole key before anything is created;
//   - hidden entries (any dot-segment: .git/hooks/x, .vscode/tasks.json) are
//     skipped unless the user opts in. A new file in an existing hidden
//     directory is the code-execution vector, and it pre-exists nowhere;
//   - existing files are skipped unless the user opts in. createWritable()
//     swaps the target in atomically on close(): an aborted transfer never
//     truncates anything, a completed one replaces the file.

// Windows reserved device names, with or without an extension (CON, com1.txt).
// https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
// Windows, macOS and Linux all cap a single file or folder name at 255 bytes.
// We check it ourselves so an over-long name is reported as "segment longer
// than 255 bytes" on its row, instead letting browser throwing its own error.
const MAX_SEGMENT_BYTES = 255;
const segmentBytes = new TextEncoder();

function codedError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
}

// Split an object key into the folder + file names to create on disk
// ('a/b/c.txt' -> ['a', 'b', 'c.txt']), or throw code 'UnsafeKey'.
// Empty segments collapse ('a//b' -> 'a/b'), as the download always did.
// Nothing else is changed: a name we cannot write safely is refused, never
// silently renamed into something the user did not ask for.
export function keyToPathSegments(key) {
    const parts = String(key).split('/').filter(Boolean);
    const unsafe = (why) => codedError('UnsafeKey', `${key}: ${why}`);
    if (!parts.length) throw unsafe('no filename');
    for (const p of parts) {
        if (p === '.' || p === '..') throw unsafe('relative path segment');
        // The browser refuses these itself: Chromium validates every name
        // against a conservative Windows-safe set on EVERY platform (verified
        // on macOS, where the OS itself would accept a colon), and answers
        // with an "TypeError: ... Name is not allowed". Refusing them
        // here instead means the row says WHY, and says it in the list before
        // the user picks a folder. Backslash is in the set because it is a
        // path separator on Windows.
        // eslint-disable-next-line no-control-regex
        if (/[\\<>:"|?*\x00-\x1f\x7f]/.test(p)) throw unsafe('character the file system does not allow');
        // Windows strips a trailing dot or space when creating the file, so
        // "package.json." would silently write package.json
        if (/[. ]$/.test(p)) throw unsafe('trailing dot or space');
        if (WINDOWS_RESERVED.test(p)) throw unsafe('reserved device name');
        if (segmentBytes.encode(p).length > MAX_SEGMENT_BYTES) throw unsafe('segment longer than 255 bytes');
    }
    return parts;
}

// Does this path contain a hidden file or folder? Any name starting with a dot
// counts, at any depth: '.env' is hidden, and so is 'proj/.git/hooks/pre-push'
// because of the '.git' in the middle.
export function isHiddenPath(segments) {
    return segments.some((s) => s.startsWith('.'));
}

// Can this key be requested from a browser at all?
//
// A pre-signed URL signs the path it was built with, but browsers resolve '.'
// and '..' segments away before sending the request (the URL spec says they
// must, and percent-encoding them does not help - %2E%2E counts as a dot
// segment too). S3 then verifies the signature against the path that actually
// arrived, finds a different one, and answers 403 SignatureDoesNotMatch -- a
// raw XML page that also prints the caller's own signing details.
//
// So a key with a dot segment is unreachable from any browser, on every path
// we have: window.open, fetch and the download anchor alike. Nothing we can do
// about it, but we can say so plainly instead of sending the user to that
// error page. (Verified: the same URL that fails in a browser succeeds with
// `curl --path-as-is`, which does not normalize.)
export function keyRequestableInBrowser(Key) {
    return !String(Key).split('/').some((s) => s === '.' || s === '..');
}

function throwIfNotRequestable(Key) {
    if (keyRequestableInBrowser(Key)) return;
    throw codedError('UnrequestableKey', `${Key}: a browser cannot request this name (it contains "." or "..")`);
}

// Would this key be skipped? Answers from the key alone, so the download list
// can flag rows up front - before the user has picked a folder. Returns null
// when the file will be saved, or the reason it won't ('UnsafeKey', 'Hidden').
// "Already exists" is not here: that one needs the chosen folder to look in.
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

// Get ready to save one object: create the folders from its key inside the
// folder the user picked, and open the file for writing. When saving the file
// would be a "bad idea", nothing is written and the error says why (err.code):
//   'UnsafeKey' - the name is not safe to write; we never touched the disk
//   'Hidden'    - a hidden file or folder, and includeHidden was not set
//   'Exists'    - the file is already there, and replaceExisting was not set

// If a name is taken by the wrong kind of thing (a folder where the file goes,
// or a file where a folder goes), the browser's own TypeMismatchError comes
// back. Either way the object is skipped and the local file is left alone.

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

// Safety net for names our own check let through. The browser answers a name
// it will not accept with a bare TypeError, which would reach the user as
// "Failed: TypeError"; turn it into the same refusal the validation produces.
// Deliberately narrow: TypeError also means "failed to fetch" elsewhere in the
// download, and that must stay distinguishable from a bad name.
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

// Stream an object from S3 into a provided WritableStream (e.g. a File System
// Access API writable), reporting progress via onProgress(loaded, total).
// pipeTo honors backpressure, so nothing will be buffered in memory.
// Giving potentially ability to have "unlimited" object size.
// `signal` (AbortSignal) cancels the transfer.
export async function streamObjectToWritable({
    Bucket, Key, size, writable, onProgress, signal, expiresIn = PRESIGN_TTL.stream,
}) {
    const url = await getSignedDownloadUrl(Bucket, Key, expiresIn);
    const resp = await fetch(url, { signal });
    if (!resp.ok) {
        // A 403 here is ambiguous: a real permission denial or expiration?
        // S3 says which in the response body, so read it and label the expired case.
        let detail = '';
        if (typeof resp.text === 'function') {
            try {
                detail = (await resp.text()).slice(0, 500);
            } catch {
                detail = ''; // body already consumed or unreadable; fall back to the status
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
    // Edge case: if no readable body stream write it at once.
    const writer = writable.getWriter();
    const buf = new Uint8Array(await resp.arrayBuffer());
    await writer.write(buf);
    await writer.close();
    if (onProgress) onProgress(buf.length, buf.length || total);
}

// Trigger a browser-native download of an object via a pre-signed URL with a
// forced attachment disposition.
// We are using this where File System Access API isn't provided/supported.
// The browser handles the transfer (and its progress) - normal behavior.
// Note: once the link is clicked the browser owns the transfer, so an expired
// link here shows as a browser download error the app never sees
// `localKey` is the name the file gets on the user's disk (see relativeKey);
// it defaults to the full key. The request always fetches `Key`.
export async function nativeDownloadObject(Bucket, Key, { expiresIn = PRESIGN_TTL.attachment, localKey = Key } = {}) {
    // The browser owns this transfer once the anchor is clicked, so a failure
    // lands on an S3 error page the app never sees. Refuse up front.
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
