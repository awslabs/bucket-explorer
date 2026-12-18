// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Phase 3: the AWS service layer (app/s3-service.js).
//
// What is tested here:
//   - client construction: WHEN_REQUIRED checksum config (the multipart
//     upload fix), region/credentials wiring, clock-skew correction;
//   - presign parameters: short per-path expiries, attachment disposition
//     with filename quote-stripping, the native-download anchor, and the
//     click-to-open path's pinned Content-Type (allow-list + download
//     fallback, so the uploader's stored type never reaches the browser);
//   - retry/backoff: which errors retry, how many attempts, what surfaces;
//   - delete batching: the 1000-key S3 limit, dedup, folder expansion in
//     folder view vs flat view, per-key error accounting;
//   - download strategies: File System Access detection, streamed download
//     with progress + abort, the buffered fallback, native download;
//   - object keys as local paths: segment validation, the hidden-entry and
//     existing-file skips, and that a refused key never touches the disk.
//
// s3CallWithRetry, deleteBatch and listAndDeletePrefix are module-private;
// they are exercised through the public deleteObjects/listAllUnderPrefix.
// Real implementations in use: TransformStream, ReadableStream and
// WritableStream are Node's (the streaming tests move real bytes).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAwsSdk, withHeaders } from './helpers/fake-aws-sdk.mjs';
import { installBrowserEnv, freshImport } from './helpers/browser-env.mjs';

const CREDS = { accessKeyId: 'ASIASVCTEST', secretAccessKey: 'svc-test-secret', sessionToken: 'svc-token' };

// Fresh fake + env + service module per test: s3-service reads window.AwsSdk
// at import time, so the fake must be installed before freshImport().
async function setup(options = {}) {
    const fake = createFakeAwsSdk();
    const env = installBrowserEnv({ sdk: fake.sdk, ...options });
    const svc = await freshImport('s3-service.js');
    svc.awsState.update({ region: 'eu-central-1', credentials: CREDS });
    return { fake, env, svc };
}

function awsError(name, extra = {}) {
    const err = new Error(name);
    err.name = name;
    return Object.assign(err, extra);
}

// ---------------------------------------------------------------------------
// Client construction
// ---------------------------------------------------------------------------

test('S3 clients are built with WHEN_REQUIRED checksums, region and the active credentials', async () => {
    const { fake, env, svc } = await setup();
    try {
        svc.awsState.s3();
        const cfg = fake.clientConfigs.s3.at(-1);
        // The documented fix: the SDK's default per-part CRC32 checksums break
        // browser multipart uploads unless the bucket CORS allows the header.
        assert.equal(cfg.requestChecksumCalculation, 'WHEN_REQUIRED');
        assert.equal(cfg.responseChecksumValidation, 'WHEN_REQUIRED');
        assert.equal(cfg.region, 'eu-central-1');
        assert.equal(cfg.credentials.sessionToken, CREDS.sessionToken);

        // The checksum overrides are S3-specific; IAM/STS clients get the
        // plain shared config.
        svc.awsState.sts();
        const stsCfg = fake.clientConfigs.sts.at(-1);
        assert.equal(stsCfg.requestChecksumCalculation, undefined);
        assert.equal(stsCfg.credentials.accessKeyId, CREDS.accessKeyId);
    } finally {
        env.uninstall();
    }
});

test('clients carry no credentials entry until credentials are provided', async () => {
    const { fake, env, svc } = await setup();
    try {
        svc.awsState.update({ credentials: null });
        svc.awsState.s3();
        const cfg = fake.clientConfigs.s3.at(-1);
        assert.equal('credentials' in cfg, false);

        // Credentials without an accessKeyId are treated as none.
        svc.awsState.update({ credentials: { secretAccessKey: 'only-half' } });
        svc.awsState.s3();
        assert.equal('credentials' in fake.clientConfigs.s3.at(-1), false);
    } finally {
        env.uninstall();
    }
});

test('correctClockSkew reads the Date header and applies systemClockOffset to later clients', async () => {
    const { fake, env, svc } = await setup();
    try {
        // S3 believes it is 2 minutes earlier than this machine.
        const skewMs = 120000;
        fake.on('HeadBucketCommand', withHeaders({}, { date: new Date(Date.now() - skewMs).toUTCString() }));

        await svc.correctClockSkew('my-bucket');

        assert.equal(fake.callsOf('HeadBucketCommand').length, 1);
        svc.awsState.s3(); // a client built AFTER the correction
        const offset = fake.clientConfigs.s3.at(-1).systemClockOffset;
        // toUTCString has 1s granularity; allow generous slack.
        assert.ok(Math.abs(offset - skewMs) < 5000, `offset ${offset} should be ~${skewMs}`);
    } finally {
        env.uninstall();
    }
});

test('correctClockSkew is non-fatal when HeadBucket fails', async () => {
    const { fake, env, svc } = await setup();
    try {
        fake.on('HeadBucketCommand', awsError('AccessDenied'));
        await svc.correctClockSkew('my-bucket'); // must not throw
        svc.awsState.s3();
        assert.equal(fake.clientConfigs.s3.at(-1).systemClockOffset, 0);
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// Bucket check (Settings dialog): local name rules + the signed probe
// ---------------------------------------------------------------------------

// Credentials typed into the form but not applied. Distinct from CREDS (the
// applied session) so a test can tell which one signed a request.
const FORM_CREDS = { accessKeyId: 'FORMKEYIDPROBE0001', secretAccessKey: 'form-secret'.padEnd(40, 'x') };

test('bucketNameProblem accepts valid names and names the rule a bad one breaks', async () => {
    const { env, svc } = await setup();
    try {
        for (const ok of ['abc', 'my-bucket', 'logs.example.com', 'a1b2c3', 'x'.repeat(63), 'data-an', '']) {
            assert.equal(svc.bucketNameProblem(ok), null, `"${ok}" is valid`);
        }
        const bad = {
            ab: /3 to 63/,
            ['x'.repeat(64)]: /3 to 63/,
            'My-Bucket': /lowercase/,
            'my_bucket': /only lowercase letters, digits, dots and hyphens/,
            'my bucket': /only lowercase/,
            '-bucket': /start and end/,
            'bucket.': /start and end/,
            'my..bucket': /two dots/,
            '192.168.5.4': /IP address/,
            'xn--bucket': /prefix "xn--"/,
            'sthree-bucket': /prefix "sthree-"/,
            'amzn-s3-demo-bucket': /prefix "amzn-s3-demo-"/,
            'bucket-s3alias': /suffix "-s3alias"/,
            'bucket--ol-s3': /suffix "--ol-s3"/,
            'bucket.mrap': /suffix ".mrap"/,
            'bucket--x-s3': /suffix "--x-s3"/,
            'bucket--table-s3': /suffix "--table-s3"/,
        };
        for (const [name, why] of Object.entries(bad)) {
            assert.match(svc.bucketNameProblem(name) || '', why, name);
        }
    } finally {
        env.uninstall();
    }
});

test('probeBucket lists one key with the form credentials through a throwaway client, leaving awsState alone', async () => {
    const { fake, env, svc } = await setup();
    try {
        fake.on('ListObjectsCommand', { Contents: [] });
        const result = await svc.probeBucket({
            bucket: 'probe-bucket',
            region: 'eu-west-1',
            credentials: { ...FORM_CREDS, sessionToken: 'form-token' },
            prefix: 'photos/',
            delimiter: '/',
        });

        assert.deepEqual(result, { state: 'ok', code: '' });
        assert.equal(fake.calls.length, 1, 'exactly one request');
        assert.deepEqual(fake.calls[0], {
            client: 's3',
            command: 'ListObjectsCommand',
            // The same call Open bucket starts with: prefix and delimiter as
            // the form has them, so a prefix-scoped policy answers the same.
            input: { Bucket: 'probe-bucket', MaxKeys: 1, Prefix: 'photos/', Delimiter: '/' },
        });
        const cfg = fake.clientConfigs.s3.at(-1);
        assert.equal(cfg.region, 'eu-west-1', 'the form region, not the session region');
        assert.deepEqual(cfg.credentials, { ...FORM_CREDS, sessionToken: 'form-token' });
        assert.equal(cfg.maxAttempts, 1, 'no retries: one request per check');
        assert.equal(cfg.requestChecksumCalculation, 'WHEN_REQUIRED', 'built like every other S3 client');

        // The session is untouched: the next regular client still carries
        // the applied region and credentials.
        svc.awsState.s3();
        const after = fake.clientConfigs.s3.at(-1);
        assert.equal(after.region, 'eu-central-1');
        assert.deepEqual(after.credentials, CREDS);
        assert.equal(svc.awsState.getRegion(), 'eu-central-1');
    } finally {
        env.uninstall();
    }
});

test('probeBucket maps what S3 lets the browser read onto the status states', async () => {
    const { fake, env, svc } = await setup();
    try {
        const http = (status) => ({ $metadata: { httpStatusCode: status } });
        const cases = [
            // A readable 403 proves the bucket exists (its CORS made it readable).
            [awsError('AccessDenied', http(403)), { state: 'refused', code: 'AccessDenied' }],
            [awsError('SignatureDoesNotMatch', http(403)), { state: 'refused', code: 'SignatureDoesNotMatch' }],
            [awsError('ExpiredToken', http(400)), { state: 'refused', code: 'ExpiredToken' }],
            [awsError('RequestTimeTooSkewed', http(403)), { state: 'refused', code: 'RequestTimeTooSkewed' }],
            [awsError('Forbidden', http(403)), { state: 'refused', code: 'Forbidden' }],
            // No HTTP status: the browser hid the response (CORS) -- missing
            // bucket, wrong region and no CORS rule all land here.
            [new TypeError('Failed to fetch'), { state: 'unreachable', code: '' }],
            // Readable variants, kept so the mapping is complete.
            [awsError('NoSuchBucket', http(404)), { state: 'missing', code: 'NoSuchBucket' }],
            [awsError('PermanentRedirect', http(301)), { state: 'wrong-region', code: 'PermanentRedirect' }],
            [awsError('AuthorizationHeaderMalformed', http(400)), { state: 'wrong-region', code: 'AuthorizationHeaderMalformed' }],
            [awsError('InvalidBucketName', http(400)), { state: 'invalid-name', code: 'InvalidBucketName' }],
            [awsError('InternalError', http(500)), { state: 'error', code: 'InternalError' }],
        ];
        for (const [err, expected] of cases) {
            fake.on('ListObjectsCommand', err);
            const result = await svc.probeBucket({ bucket: 'b-probe', region: 'eu-west-1', credentials: FORM_CREDS });
            assert.deepEqual(result, expected, `${err.name}`);
        }
    } finally {
        env.uninstall();
    }
});

test('probeBucket reports an aborted check as cancelled and never sends unsigned', async () => {
    const { fake, env, svc } = await setup();
    try {
        // Aborted while in flight: whatever S3 answered must be ignored.
        const controller = new AbortController();
        fake.on('ListObjectsCommand', () => {
            controller.abort();
            return {};
        });
        const aborted = await svc.probeBucket({
            bucket: 'b-probe', region: 'eu-west-1', credentials: FORM_CREDS, signal: controller.signal,
        });
        assert.equal(aborted.state, 'cancelled');

        // The SDK's own abort error, same outcome.
        fake.on('ListObjectsCommand', awsError('AbortError'));
        assert.equal((await svc.probeBucket({ bucket: 'b-probe', credentials: FORM_CREDS })).state, 'cancelled');

        // No (complete) credentials: nothing is sent at all.
        const sent = fake.calls.length;
        for (const credentials of [null, undefined, { accessKeyId: 'FORMKEYIDPROBE0001' }, { secretAccessKey: 'x' }]) {
            const skipped = await svc.probeBucket({ bucket: 'b-probe', region: 'eu-west-1', credentials });
            assert.equal(skipped.state, 'skipped');
        }
        assert.equal(fake.calls.length, sent, 'no request without credentials');
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// Presigned URLs + native download
// ---------------------------------------------------------------------------

// The bare presign is what the streaming path uses (it fetch()es the bytes
// itself, so no response overrides are needed). The object table does NOT use
// it any more -- see the getSignedOpenUrl tests below.
test('getSignedDownloadUrl without options presigns a bare GET at the 15s default', async () => {
    const { fake, env, svc } = await setup();
    try {
        const url = await svc.getSignedDownloadUrl('my-bucket', 'docs/report.pdf');
        assert.ok(url.startsWith('https://presigned.invalid/'));
        assert.equal(fake.presignCalls.length, 1);
        const call = fake.presignCalls[0];
        assert.equal(call.command, 'GetObjectCommand');
        assert.equal(call.options.expiresIn, svc.PRESIGN_TTL.open);
        assert.equal(call.options.expiresIn, 15);
        assert.deepEqual(call.input, { Bucket: 'my-bucket', Key: 'docs/report.pdf' });
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// Click-to-open: the response Content-Type is pinned by the app, not the uploader
// ---------------------------------------------------------------------------

test('getSignedOpenUrl serves allow-listed types inline with a pinned Content-Type', async () => {
    const { fake, env, svc } = await setup();
    try {
        const url = await svc.getSignedOpenUrl('my-bucket', 'photos/2026/cat.png');
        assert.ok(url.startsWith('https://presigned.invalid/'));
        const call = fake.presignCalls[0];
        assert.equal(call.command, 'GetObjectCommand');
        assert.equal(call.options.expiresIn, svc.PRESIGN_TTL.open);
        assert.deepEqual(call.input, {
            Bucket: 'my-bucket',
            Key: 'photos/2026/cat.png',
            ResponseContentType: 'image/png',
            ResponseContentDisposition: 'inline; filename="photos_2026_cat.png"',
        });
    } finally {
        env.uninstall();
    }
});

test('getSignedOpenUrl picks the type from the LAST extension, case-insensitively', async () => {
    const { fake, env, svc } = await setup();
    try {
        // Stored as text/html by an attacker; served as image/png => a broken
        // image, not a document. The double extension buys nothing.
        await svc.getSignedOpenUrl('my-bucket', 'evil.html.PNG');
        assert.equal(fake.presignCalls[0].input.ResponseContentType, 'image/png');
        await svc.getSignedOpenUrl('my-bucket', 'docs/Report.Pdf');
        assert.equal(fake.presignCalls[1].input.ResponseContentType, 'application/pdf');
        await svc.getSignedOpenUrl('my-bucket', 'app.LOG');
        assert.equal(fake.presignCalls[2].input.ResponseContentType, 'text/plain; charset=utf-8');
    } finally {
        env.uninstall();
    }
});

test('getSignedOpenUrl shows markup as source: html/svg/xml are pinned to text/plain', async () => {
    const { fake, env, svc } = await setup();
    try {
        for (const key of ['index.html', 'page.htm', 'doc.xhtml', 'logo.svg', 'feed.xml']) {
            await svc.getSignedOpenUrl('my-bucket', key);
            const input = fake.presignCalls.at(-1).input;
            assert.equal(input.ResponseContentType, 'text/plain; charset=utf-8', key);
            assert.equal(input.ResponseContentDisposition, `inline; filename="${key}"`, key);
        }
    } finally {
        env.uninstall();
    }
});

test('getSignedOpenUrl forces a download for anything not on the allow-list', async () => {
    const { fake, env, svc } = await setup();
    try {
        for (const [key, filename] of [
            ['archive.zip', 'archive.zip'],
            ['bin/tool.exe', 'bin_tool.exe'],
            ['README', 'README'], // no extension
            ['data/.hidden', 'data_.hidden'], // dotfile: "hidden" is not a type
            ['clip.mp4', 'clip.mp4'], // media: deliberately not inline (Range requests outlive the TTL)
            ['track.mp3', 'track.mp3'],
        ]) {
            await svc.getSignedOpenUrl('my-bucket', key);
            const input = fake.presignCalls.at(-1).input;
            assert.equal(input.ResponseContentType, undefined, key);
            assert.equal(input.ResponseContentDisposition, `attachment; filename="${filename}"`, key);
        }
    } finally {
        env.uninstall();
    }
});

test('getSignedOpenUrl strips double quotes from the filename on both branches', async () => {
    const { fake, env, svc } = await setup();
    try {
        await svc.getSignedOpenUrl('my-bucket', 'evil".png');
        assert.equal(fake.presignCalls[0].input.ResponseContentDisposition, 'inline; filename="evil.png"');
        await svc.getSignedOpenUrl('my-bucket', 'evil".zip');
        assert.equal(fake.presignCalls[1].input.ResponseContentDisposition, 'attachment; filename="evil.zip"');
    } finally {
        env.uninstall();
    }
});

// The allow-list IS the control. Someone adding `svg: 'image/svg+xml'` for a
// nicer preview, or widening a text type to text/html, is mapped to predefined content-types
test('INLINE_TYPES only holds raster images, PDF and text/plain, and is frozen', async () => {
    const { env, svc } = await setup();
    try {
        const forbidden = /html|xml|svg|javascript|ecmascript|x509|octet-stream|audio|video/i;
        const allowed = /^(image\/(png|jpeg|gif|webp|avif|bmp)|application\/pdf|text\/plain; charset=utf-8)$/;
        assert.ok(Object.keys(svc.INLINE_TYPES).length > 0);
        for (const [ext, type] of Object.entries(svc.INLINE_TYPES)) {
            assert.doesNotMatch(type, forbidden, `${ext} -> ${type}`);
            assert.match(type, allowed, `${ext} -> ${type}`);
            assert.equal(ext, ext.toLowerCase(), `${ext}: keys are lower-case (lookup lower-cases the extension)`);
        }
        assert.throws(() => { svc.INLINE_TYPES.svg = 'image/svg+xml'; }, TypeError);
        assert.throws(() => { svc.INLINE_TYPES.exe = 'text/html'; }, TypeError);

        assert.equal(svc.inlineContentType('logo.svg'), 'text/plain; charset=utf-8');
        assert.equal(svc.inlineContentType('a/b/c.JPG'), 'image/jpeg');
        assert.equal(svc.inlineContentType('noext'), null);
    } finally {
        env.uninstall();
    }
});

// A pre-signed URL is a bearer credential: it reads the object with no AWS
// identity until it expires, and it persists in browser history and download
// manager records. These numbers ARE the control, so pin them -- a silent bump
// back toward an hour is the regression to catch.
test('presign lifetimes stay at the per-path minimums', async () => {
    const { env, svc } = await setup();
    try {
        assert.deepEqual({ ...svc.PRESIGN_TTL }, { open: 15, stream: 60, attachment: 60 });
        for (const ttl of Object.values(svc.PRESIGN_TTL)) {
            assert.ok(ttl <= 60, 'no path may exceed 60s');
            assert.ok(ttl >= 15, 'below ~15s, clock skew alone expires the URL');
        }
        // Frozen so a caller cannot widen the window at runtime.
        assert.throws(() => { svc.PRESIGN_TTL.stream = 3600; }, TypeError);
    } finally {
        env.uninstall();
    }
});

test('attachment downloads force a content disposition and strip quotes from the filename', async () => {
    const { fake, env, svc } = await setup();
    try {
        // A double quote in the filename could otherwise break out of the
        // quoted filename= parameter of the disposition header.
        await svc.getSignedDownloadUrl('my-bucket', 'k', 3600, { attachmentFilename: 'evil".txt' });
        const call = fake.presignCalls[0];
        assert.equal(call.options.expiresIn, 3600);
        assert.equal(call.input.ResponseContentDisposition, 'attachment; filename="evil.txt"');
    } finally {
        env.uninstall();
    }
});

test('nativeDownloadObject clicks a temporary noopener anchor with a short attachment URL', async () => {
    const { fake, env, svc } = await setup();
    try {
        await svc.nativeDownloadObject('my-bucket', 'folder/sub/file.txt');

        const call = fake.presignCalls[0];
        assert.equal(call.options.expiresIn, svc.PRESIGN_TTL.attachment);
        assert.equal(call.options.expiresIn, 60, 'was 3600 -- the browser owns this transfer, so it cannot go lower');
        assert.equal(call.input.ResponseContentDisposition, 'attachment; filename="folder_sub_file.txt"');

        const anchor = env.document.__created.at(-1);
        assert.equal(anchor.tagName, 'A');
        assert.equal(anchor.download, 'folder_sub_file.txt');
        assert.equal(anchor.rel, 'noopener noreferrer');
        assert.ok(anchor.href.startsWith('https://presigned.invalid/'));
        assert.equal(anchor.clicked, 1);
        assert.equal(anchor.removed, true, 'the anchor is cleaned up');
    } finally {
        env.uninstall();
    }
});

// A pre-signed URL signs a path, but browsers resolve '.' and '..' segments
// away before sending, so S3 verifies a different path and answers 403
// SignatureDoesNotMatch -- an XML page that also prints the caller's signing
// details. Verified out of band: the same URL succeeds with
// `curl --path-as-is` and fails with plain curl. Refuse before presigning so
// the app reports it instead of navigating the user to that page.
test('keys with dot segments are refused before presigning, on both browser paths', async () => {
    const { fake, env, svc } = await setup();
    try {
        assert.equal(svc.keyRequestableInBrowser('dl-test/assets/logo.png'), true);
        assert.equal(svc.keyRequestableInBrowser('dots.in.name/v1.2.3/file.txt'), true, 'dots inside a name are fine');
        assert.equal(svc.keyRequestableInBrowser('dl-test/a/../evil3.txt'), false);
        assert.equal(svc.keyRequestableInBrowser('dl-test/sub/../../evil2.txt'), false);
        assert.equal(svc.keyRequestableInBrowser('a/./b.txt'), false);
        assert.equal(svc.keyRequestableInBrowser('..'), false);

        const unrequestable = (err) => err.code === 'UnrequestableKey' && /cannot request this name/.test(err.message);
        await assert.rejects(() => svc.getSignedOpenUrl('my-bucket', 'dl-test/a/../evil3.txt'), unrequestable);
        await assert.rejects(() => svc.nativeDownloadObject('my-bucket', 'dl-test/a/../evil3.txt'), unrequestable);

        assert.equal(fake.presignCalls.length, 0, 'no URL is signed for a key no browser can fetch');
        assert.equal(env.document.__created.length, 0, 'and no download anchor is created');

        // The safe key still works, so the guard is not over-broad.
        await svc.nativeDownloadObject('my-bucket', 'dl-test/assets/logo.png');
        assert.equal(fake.presignCalls.length, 1);
    } finally {
        env.uninstall();
    }
});

test('key2filename flattens keys into safe filenames', async () => {
    const { env, svc } = await setup();
    try {
        assert.equal(svc.key2filename('folder/sub/file.txt'), 'folder_sub_file.txt');
        assert.equal(svc.key2filename('folder/'), 'folder');
        assert.equal(svc.key2filename('a//b'), 'a_b');
        assert.equal(svc.key2filename('///'), 'download');
    } finally {
        env.uninstall();
    }
});

test('relativeKey strips the browsed prefix and keeps what is below it', async () => {
    const { env, svc } = await setup();
    try {
        assert.equal(svc.relativeKey('photos/2026/cat.png', 'photos/2026/'), 'cat.png');
        assert.equal(svc.relativeKey('photos/2026/trip/day1.jpg', 'photos/2026/'), 'trip/day1.jpg',
            'structure below the current folder survives');
        assert.equal(svc.relativeKey('photos/2026/cat.png', 'photos/'), '2026/cat.png');

        // No prefix (bucket root / flat view): unchanged.
        assert.equal(svc.relativeKey('photos/2026/cat.png', ''), 'photos/2026/cat.png');
        assert.equal(svc.relativeKey('photos/2026/cat.png', undefined), 'photos/2026/cat.png');
        assert.equal(svc.relativeKey('photos/2026/cat.png', null), 'photos/2026/cat.png');

        // Not under the prefix: never guessed, the full key is kept.
        assert.equal(svc.relativeKey('other/x.txt', 'photos/'), 'other/x.txt');
        // A prefix match must be a string prefix, not a "folder" match: 'photos'
        // without the slash is not the browsed folder, so nothing is stripped
        // from a key that merely starts with those letters either way.
        assert.equal(svc.relativeKey('photosX/x.txt', 'photos/'), 'photosX/x.txt');

        // The key IS the prefix (a placeholder object): nothing left to name,
        // so the full key is returned rather than an empty string.
        assert.equal(svc.relativeKey('photos/', 'photos/'), 'photos/');
    } finally {
        env.uninstall();
    }
});

test('nativeDownloadObject names the file from localKey but requests Key', async () => {
    const { fake, env, svc } = await setup();
    try {
        await svc.nativeDownloadObject('my-bucket', 'photos/2026/trip/day1.jpg', { localKey: 'trip/day1.jpg' });

        const call = fake.presignCalls[0];
        assert.equal(call.input.Key, 'photos/2026/trip/day1.jpg');
        assert.equal(call.input.ResponseContentDisposition, 'attachment; filename="trip_day1.jpg"');
        assert.equal(env.document.__created.at(-1).download, 'trip_day1.jpg');
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// Retry / backoff (via the public deleteObjects)
// ---------------------------------------------------------------------------

test('throttling errors are retried with backoff until the call succeeds', async () => {
    const { fake, env, svc } = await setup();
    try {
        env.fastTimers(); // collapse the exponential backoff sleeps
        fake.queue('DeleteObjectsCommand', [
            awsError('SlowDown'),
            awsError('InternalError', { $metadata: { httpStatusCode: 503 } }),
            {}, // third attempt succeeds
        ]);

        const total = await svc.deleteObjects({
            Bucket: 'my-bucket',
            objects: [{ key: 'a.txt', isFolder: false }],
            delimiter: '/',
        });

        assert.equal(total, 1);
        assert.equal(fake.callsOf('DeleteObjectsCommand').length, 3);
    } finally {
        env.uninstall();
    }
});

test('non-retryable errors surface immediately without retries', async () => {
    const { fake, env, svc } = await setup();
    try {
        env.fastTimers();
        fake.on('DeleteObjectsCommand', awsError('AccessDenied'));

        await assert.rejects(
            () => svc.deleteObjects({ Bucket: 'b', objects: [{ key: 'a.txt' }], delimiter: '/' }),
            (err) => err.name === 'AccessDenied',
        );
        assert.equal(fake.callsOf('DeleteObjectsCommand').length, 1, 'AccessDenied must not be retried');
    } finally {
        env.uninstall();
    }
});

test('retries stop after five attempts and the last error surfaces', async () => {
    const { fake, env, svc } = await setup();
    try {
        env.fastTimers();
        fake.on('DeleteObjectsCommand', awsError('SlowDown')); // fails forever

        await assert.rejects(
            () => svc.deleteObjects({ Bucket: 'b', objects: [{ key: 'a.txt' }], delimiter: '/' }),
            (err) => err.name === 'SlowDown',
        );
        // attempt 0 + 5 retries = 6 calls, then give up.
        assert.equal(fake.callsOf('DeleteObjectsCommand').length, 6);
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// Delete batching
// ---------------------------------------------------------------------------

test('deletes are batched at the S3 limit of 1000 keys with cumulative progress', async () => {
    const { fake, env, svc } = await setup();
    try {
        const objects = Array.from({ length: 1500 }, (_, i) => ({ key: `k/${i}.bin`, isFolder: false }));
        const progress = [];

        const total = await svc.deleteObjects({
            Bucket: 'my-bucket',
            objects,
            delimiter: '/',
            onProgress: (n) => progress.push(n),
        });

        assert.equal(total, 1500);
        const inputs = fake.inputsOf('DeleteObjectsCommand');
        assert.equal(inputs.length, 2);
        assert.equal(inputs[0].Delete.Objects.length, 1000, 'first batch at the hard limit');
        assert.equal(inputs[1].Delete.Objects.length, 500);
        assert.equal(inputs[0].Delete.Quiet, true);
        assert.deepEqual(progress, [1000, 1500]);
    } finally {
        env.uninstall();
    }
});

test('duplicate keys in a selection are deleted only once', async () => {
    const { fake, env, svc } = await setup();
    try {
        const total = await svc.deleteObjects({
            Bucket: 'b',
            objects: [{ key: 'a.txt' }, { key: 'a.txt' }, { key: 'b.txt' }],
            delimiter: '/',
        });
        assert.equal(total, 2);
        assert.deepEqual(
            fake.inputsOf('DeleteObjectsCommand')[0].Delete.Objects.map((o) => o.Key),
            ['a.txt', 'b.txt'],
        );
    } finally {
        env.uninstall();
    }
});

test('folder selections in folder view are deleted page by page, keeping order coherent', async () => {
    const { fake, env, svc } = await setup();
    try {
        fake.queue('ListObjectsV2Command', [
            {
                Contents: [{ Key: 'docs/a.txt' }, { Key: 'docs/b.txt' }],
                IsTruncated: true,
                NextContinuationToken: 'page-2',
            },
            { Contents: [{ Key: 'docs/c.txt' }], IsTruncated: false },
        ]);
        const progress = [];

        // An individual key before and after the folder: the buffer must be
        // flushed before the folder streams, so progress stays coherent.
        const total = await svc.deleteObjects({
            Bucket: 'my-bucket',
            objects: [{ key: 'solo1.txt' }, { key: 'docs/', isFolder: true }, { key: 'solo2.txt' }],
            delimiter: '/',
            onProgress: (n) => progress.push(n),
        });

        assert.equal(total, 5);
        const listInputs = fake.inputsOf('ListObjectsV2Command');
        assert.equal(listInputs.length, 2);
        assert.equal(listInputs[0].Prefix, 'docs/');
        assert.equal(listInputs[0].MaxKeys, 1000);
        assert.equal(listInputs[1].ContinuationToken, 'page-2', 'pagination token echoed back');

        const deleteInputs = fake.inputsOf('DeleteObjectsCommand').map((i) => i.Delete.Objects.map((o) => o.Key));
        assert.deepEqual(deleteInputs, [
            ['solo1.txt'], // flushed before the folder
            ['docs/a.txt', 'docs/b.txt'], // folder page 1
            ['docs/c.txt'], // folder page 2
            ['solo2.txt'], // final flush
        ]);
        assert.deepEqual(progress, [1, 3, 4, 5]);
    } finally {
        env.uninstall();
    }
});

test('folder keys are not expanded in flat view', async () => {
    const { fake, env, svc } = await setup();
    try {
        const total = await svc.deleteObjects({
            Bucket: 'b',
            objects: [{ key: 'docs/', isFolder: true }],
            delimiter: '', // flat listing: the folder row IS the zero-byte object
        });
        assert.equal(total, 1);
        assert.equal(fake.callsOf('ListObjectsV2Command').length, 0, 'no expansion listing');
        assert.deepEqual(fake.inputsOf('DeleteObjectsCommand')[0].Delete.Objects, [{ Key: 'docs/' }]);
    } finally {
        env.uninstall();
    }
});

test('per-key delete errors reduce the reported count', async () => {
    const { fake, env, svc } = await setup();
    try {
        fake.on('DeleteObjectsCommand', {
            Errors: [{ Key: 'b.txt', Code: 'AccessDenied' }],
        });
        const total = await svc.deleteObjects({
            Bucket: 'b',
            objects: [{ key: 'a.txt' }, { key: 'b.txt' }, { key: 'c.txt' }],
            delimiter: '/',
        });
        assert.equal(total, 2, 'three attempted, one failed');
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// Recoverability (getBucketVersioning)
// ---------------------------------------------------------------------------
//
// Advisory only: it must never throw, and 'Unknown' must stay distinguishable
// from 'Disabled' so the UI can say "could not check" instead of claiming the
// bucket is unversioned.

test('getBucketVersioning reports Enabled and MFA Delete', async () => {
    const { fake, env, svc } = await setup();
    try {
        fake.on('GetBucketVersioningCommand', { Status: 'Enabled', MFADelete: 'Enabled' });
        assert.deepEqual(
            await svc.getBucketVersioning('b'),
            { status: 'Enabled', mfaDelete: true },
        );
    } finally {
        env.uninstall();
    }
});

test('getBucketVersioning treats a missing Status as never-versioned', async () => {
    const { fake, env, svc } = await setup();
    try {
        // S3 omits Status entirely on a bucket where versioning was never on.
        fake.on('GetBucketVersioningCommand', {});
        assert.deepEqual(
            await svc.getBucketVersioning('b'),
            { status: 'Disabled', mfaDelete: false },
        );

        fake.on('GetBucketVersioningCommand', { Status: 'Suspended' });
        assert.equal((await svc.getBucketVersioning('b')).status, 'Suspended');
    } finally {
        env.uninstall();
    }
});

test('getBucketVersioning returns Unknown instead of throwing when the permission is denied', async () => {
    const { fake, env, svc } = await setup();
    try {
        env.fastTimers();
        fake.on('GetBucketVersioningCommand', awsError('AccessDenied'));

        // A denied advisory lookup must not block a delete the user may perform.
        assert.deepEqual(
            await svc.getBucketVersioning('b'),
            { status: 'Unknown', mfaDelete: null },
        );
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// Cancellation (deleteObjects signal)
// ---------------------------------------------------------------------------

test('deleteObjects stops a recursive prefix delete when the signal aborts', async () => {
    const { fake, env, svc } = await setup();
    try {
        const controller = new AbortController();
        // Page 1 arrives, then the user hits Stop; the abort is observed before
        // page 2 is listed.
        fake.on('ListObjectsV2Command', () => {
            controller.abort();
            return {
                Contents: [{ Key: 'docs/a.txt' }],
                IsTruncated: true,
                NextContinuationToken: 'page-2',
            };
        });

        await assert.rejects(
            () => svc.deleteObjects({
                Bucket: 'b',
                objects: [{ key: 'docs/', isFolder: true }],
                delimiter: '/',
                signal: controller.signal,
            }),
            (err) => err.name === 'AbortError',
        );

        // Page 1 was already deleted -- that cannot be recalled -- but the
        // recursion stopped instead of walking the rest of the prefix.
        assert.equal(fake.callsOf('DeleteObjectsCommand').length, 1);
        assert.equal(fake.callsOf('ListObjectsV2Command').length, 1);
    } finally {
        env.uninstall();
    }
});

test('deleteObjects deletes nothing when the signal is already aborted', async () => {
    const { fake, env, svc } = await setup();
    try {
        const controller = new AbortController();
        controller.abort();

        await assert.rejects(
            () => svc.deleteObjects({
                Bucket: 'b',
                objects: [{ key: 'a.txt' }, { key: 'docs/', isFolder: true }],
                delimiter: '/',
                signal: controller.signal,
            }),
            (err) => err.name === 'AbortError',
        );
        assert.equal(fake.callsOf('DeleteObjectsCommand').length, 0);
        assert.equal(fake.callsOf('ListObjectsV2Command').length, 0);
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// Delete preflight (previewDelete)
// ---------------------------------------------------------------------------
//
// The security property under test: the number shown before a recursive delete
// must be the number of objects actually removed, not the number of rows the
// user selected. Each test pins one way that number could lie.

test('previewDelete counts every key under a prefix across pages, placeholders included', async () => {
    const { fake, env, svc } = await setup();
    try {
        fake.queue('ListObjectsV2Command', [
            {
                Contents: [
                    { Key: 'docs/', Size: 0 }, // placeholder: the delete removes it, so it counts
                    { Key: 'docs/a.txt', Size: 10 },
                ],
                IsTruncated: true,
                NextContinuationToken: 'page-2',
            },
            { Contents: [{ Key: 'docs/deep/b.txt', Size: 5 }], IsTruncated: false },
        ]);

        const preview = await svc.previewDelete({
            Bucket: 'my-bucket',
            objects: [{ key: 'docs/', isFolder: true }],
            delimiter: '/',
        });

        // One selected row -> three objects. This gap is the whole finding.
        assert.equal(preview.rowCount, 1);
        assert.equal(preview.count, 3);
        assert.equal(preview.bytes, 15);
        assert.equal(preview.capped, false);
        assert.equal(preview.rows[0].expanded, true);
        assert.equal(preview.rows[0].count, 3);

        const inputs = fake.inputsOf('ListObjectsV2Command');
        assert.equal(inputs.length, 2);
        assert.equal(inputs[0].Prefix, 'docs/');
        assert.equal(inputs[1].ContinuationToken, 'page-2', 'pagination token echoed back');
    } finally {
        env.uninstall();
    }
});

test('previewDelete mirrors deleteObjects in flat mode: a folder key is one object, not a prefix', async () => {
    const { fake, env, svc } = await setup();
    try {
        const preview = await svc.previewDelete({
            Bucket: 'b',
            objects: [{ key: 'docs/', isFolder: true, size: 0 }],
            delimiter: '', // no delimiter -> deleteObjects does not expand either
        });

        assert.equal(fake.callsOf('ListObjectsV2Command').length, 0, 'no expansion listing');
        assert.equal(preview.count, 1);
        assert.equal(preview.rows[0].expanded, false);
    } finally {
        env.uninstall();
    }
});

test('previewDelete stops at the cap and reports the count as a lower bound', async () => {
    const { fake, env, svc } = await setup();
    try {
        // A prefix that never stops paginating: 2 keys per page, always truncated.
        fake.on('ListObjectsV2Command', () => ({
            Contents: [{ Key: 'big/x', Size: 1 }, { Key: 'big/y', Size: 1 }],
            IsTruncated: true,
            NextContinuationToken: 'more',
        }));

        const preview = await svc.previewDelete({
            Bucket: 'b',
            objects: [{ key: 'big/', isFolder: true }],
            delimiter: '/',
            cap: 5,
        });

        assert.equal(preview.capped, true, 'capped marks the count as "at least"');
        assert.equal(preview.count, 6, '3 pages of 2 -- stops on the page that crosses the cap');
        assert.equal(fake.callsOf('ListObjectsV2Command').length, 3, 'does not keep walking');
    } finally {
        env.uninstall();
    }
});

test('previewDelete does not double-count a folder selected together with its own contents', async () => {
    const { fake, env, svc } = await setup();
    try {
        fake.on('ListObjectsV2Command', {
            Contents: [{ Key: 'docs/a.txt', Size: 10 }],
            IsTruncated: false,
        });

        const preview = await svc.previewDelete({
            Bucket: 'b',
            objects: [
                { key: 'docs/', isFolder: true },
                { key: 'docs/deep/', isFolder: true }, // nested inside docs/
                { key: 'docs/a.txt' }, // already covered by docs/
                { key: 'docs/', isFolder: true }, // exact repeat
            ],
            delimiter: '/',
        });

        assert.equal(preview.rowCount, 1, 'only the outermost prefix survives');
        assert.equal(preview.count, 1);
        assert.equal(fake.callsOf('ListObjectsV2Command').length, 1);
    } finally {
        env.uninstall();
    }
});

test('previewDelete reports progress per page so a long count is visible', async () => {
    const { fake, env, svc } = await setup();
    try {
        fake.queue('ListObjectsV2Command', [
            { Contents: [{ Key: 'p/1', Size: 1 }], IsTruncated: true, NextContinuationToken: 't' },
            { Contents: [{ Key: 'p/2', Size: 2 }], IsTruncated: false },
        ]);

        const seen = [];
        const preview = await svc.previewDelete({
            Bucket: 'b',
            objects: [{ key: 'p/', isFolder: true }],
            delimiter: '/',
            onProgress: (p) => seen.push({ ...p }),
        });

        assert.deepEqual(seen.map((p) => p.count), [1, 2], 'cumulative, one report per page');
        assert.equal(seen.at(-1).bytes, 3);
        assert.equal(preview.count, 2);
    } finally {
        env.uninstall();
    }
});

test('previewDelete aborts between pages when the caller cancels', async () => {
    const { fake, env, svc } = await setup();
    try {
        const controller = new AbortController();
        fake.on('ListObjectsV2Command', () => {
            controller.abort(); // user closes the modal mid-count
            return { Contents: [{ Key: 'p/1', Size: 1 }], IsTruncated: true, NextContinuationToken: 't' };
        });

        await assert.rejects(
            () => svc.previewDelete({
                Bucket: 'b',
                objects: [{ key: 'p/', isFolder: true }],
                delimiter: '/',
                signal: controller.signal,
            }),
            (err) => err.name === 'AbortError',
        );
        assert.equal(fake.callsOf('ListObjectsV2Command').length, 1, 'stopped instead of paginating on');
    } finally {
        env.uninstall();
    }
});

test('dedupeDeleteSelection keeps every row when there is no delimiter to expand', async () => {
    const { env, svc } = await setup();
    try {
        const rows = [{ key: 'docs/' }, { key: 'docs/a.txt' }, { key: '' }, null];
        assert.deepEqual(
            svc.dedupeDeleteSelection(rows, '').map((r) => r.key),
            ['docs/', 'docs/a.txt'],
            'nothing covers anything in flat mode; empty/null rows dropped',
        );
        assert.deepEqual(
            svc.dedupeDeleteSelection(rows, '/').map((r) => r.key),
            ['docs/'],
            'with a delimiter the prefix swallows its own contents',
        );
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// Selection expansion (download path)
// ---------------------------------------------------------------------------

test('expandSelectionToObjects flattens folders, skips placeholders and dedups', async () => {
    const { fake, env, svc } = await setup();
    try {
        fake.queue('ListObjectsV2Command', [
            {
                Contents: [
                    { Key: 'docs/', Size: 0 }, // zero-byte folder placeholder: skipped
                    { Key: 'docs/a.txt', Size: 11 },
                    { Key: 'docs/deep/b.txt', Size: 22 },
                ],
                IsTruncated: false,
            },
        ]);

        const flat = await svc.expandSelectionToObjects({
            Bucket: 'my-bucket',
            objects: [
                { key: 'docs/a.txt', isFolder: false, size: 11 }, // also inside the folder -> dedup
                { key: 'docs/', isFolder: true },
            ],
        });

        assert.deepEqual(flat, [
            { key: 'docs/a.txt', size: 11 },
            { key: 'docs/deep/b.txt', size: 22 },
        ]);
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// Download strategies
// ---------------------------------------------------------------------------

test('downloadSupportsFileSystem detects the File System Access API', async () => {
    const plain = await setup();
    try {
        assert.equal(plain.svc.downloadSupportsFileSystem(), false);
    } finally {
        plain.env.uninstall();
    }

    const chromium = await setup({ fileSystemAccess: true });
    try {
        assert.equal(chromium.svc.downloadSupportsFileSystem(), true);
    } finally {
        chromium.env.uninstall();
    }
});

test('streamObjectToWritable pipes real bytes with cumulative progress', async () => {
    const { fake, env, svc } = await setup();
    try {
        fake.presignUrl = () => 'https://presigned.invalid/object';
        const body = new ReadableStream({
            start(controller) {
                controller.enqueue(new Uint8Array([1, 2, 3]));
                controller.enqueue(new Uint8Array([4, 5]));
                controller.close();
            },
        });
        env.route('https://presigned.invalid/object', {
            ok: true, status: 200, headers: { get: () => null }, body,
        });

        const written = [];
        const writable = new WritableStream({
            write(chunk) {
                written.push(...chunk);
            },
        });
        const progress = [];
        const controller = new AbortController();

        await svc.streamObjectToWritable({
            Bucket: 'my-bucket',
            Key: 'big.bin',
            size: 5,
            writable,
            onProgress: (loaded, total) => progress.push([loaded, total]),
            signal: controller.signal,
        });

        assert.deepEqual(written, [1, 2, 3, 4, 5], 'the exact bytes reach the writable');
        assert.deepEqual(progress, [[3, 5], [5, 5]]);
        // The presign uses the short stream expiry (S3 authenticates at request
        // time, so a long transfer is unaffected by it), and the abort signal is
        // handed to fetch (cancel support for large transfers).
        assert.equal(fake.presignCalls[0].options.expiresIn, svc.PRESIGN_TTL.stream);
        assert.equal(fake.presignCalls[0].options.expiresIn, 60);
        assert.equal(env.fetchCalls.at(-1).init.signal, controller.signal);
    } finally {
        env.uninstall();
    }
});

test('an abort signal cancels a streaming download mid-transfer', async () => {
    const { fake, env, svc } = await setup();
    try {
        fake.presignUrl = () => 'https://presigned.invalid/object';
        const controller = new AbortController();
        // An endless source: only an abort can end this transfer.
        const body = new ReadableStream({
            pull(streamController) {
                streamController.enqueue(new Uint8Array(1024));
            },
        });
        env.route('https://presigned.invalid/object', {
            ok: true, status: 200, headers: { get: () => null }, body,
        });
        const writable = new WritableStream({ write() {} });

        await assert.rejects(
            () => svc.streamObjectToWritable({
                Bucket: 'b',
                Key: 'huge.bin',
                size: 0,
                writable,
                onProgress: () => controller.abort(), // abort after the first chunk
                signal: controller.signal,
            }),
            (err) => err.name === 'AbortError',
        );
    } finally {
        env.uninstall();
    }
});

test('streamObjectToWritable surfaces HTTP failures with the status code', async () => {
    const { fake, env, svc } = await setup();
    try {
        fake.presignUrl = () => 'https://presigned.invalid/object';
        env.route('https://presigned.invalid/object', { ok: false, status: 403 });

        await assert.rejects(
            () => svc.streamObjectToWritable({
                Bucket: 'b', Key: 'k', size: 1, writable: new WritableStream({ write() {} }),
            }),
            (err) => /Download failed \(HTTP 403\)/.test(err.message) && err.statusCode === 403,
        );
    } finally {
        env.uninstall();
    }
});

// With short-lived URLs an expired signature becomes a plausible failure, and it
// arrives as the same 403 as a real permission denial. Telling them apart keeps
// the UI from sending the user to fix IAM when the real cause is a late start or
// a skewed clock.
test('streamObjectToWritable distinguishes an expired signature from a real denial', async () => {
    const { fake, env, svc } = await setup();
    try {
        fake.presignUrl = () => 'https://presigned.invalid/object';
        env.route('https://presigned.invalid/object', {
            ok: false,
            status: 403,
            text: async () => '<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>',
        });

        await assert.rejects(
            () => svc.streamObjectToWritable({
                Bucket: 'b', Key: 'k', size: 1, writable: new WritableStream({ write() {} }),
            }),
            (err) => err.code === 'ExpiredPresign'
                && err.statusCode === 403
                && /expired before the transfer started/.test(err.message)
                // The S3 body must not be pasted into the message shown to users.
                && !/<Error>/.test(err.message),
        );
    } finally {
        env.uninstall();
    }
});

test('a genuine 403 is not mislabelled as an expired link', async () => {
    const { fake, env, svc } = await setup();
    try {
        fake.presignUrl = () => 'https://presigned.invalid/object';
        env.route('https://presigned.invalid/object', {
            ok: false,
            status: 403,
            text: async () => '<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>',
        });

        await assert.rejects(
            () => svc.streamObjectToWritable({
                Bucket: 'b', Key: 'k', size: 1, writable: new WritableStream({ write() {} }),
            }),
            (err) => err.code !== 'ExpiredPresign' && err.statusCode === 403,
        );
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// Object keys as local paths (File System Access download)
// ---------------------------------------------------------------------------
//
// The user grants readwrite on ONE directory; the bucket's keys then decide
// every path created under it, and anyone with PutObject picks the keys. The
// folder structure is kept, so the control is on the segments and on what
// happens when the path already exists. A fake directory tree records every
// handle call, so the tests can prove what was NOT touched.

function fakeDirectory(tree = {}) {
    // tree: { name: 'file' | { ...subtree } }
    const calls = [];
    const domError = (name) => Object.assign(new Error(name), { name });
    const makeFile = (path) => ({
        kind: 'file',
        path,
        createWritable() {
            calls.push(['createWritable', path]);
            return { path, written: true };
        },
    });
    const makeDir = (node, path) => ({
        kind: 'directory',
        name: path.split('/').pop() || 'root',
        async getDirectoryHandle(name, opts = {}) {
            calls.push(['getDirectoryHandle', `${path}${name}`, !!opts.create]);
            if (name in node) {
                if (node[name] === 'file') throw domError('TypeMismatchError');
                return makeDir(node[name], `${path}${name}/`);
            }
            if (!opts.create) throw domError('NotFoundError');
            node[name] = {};
            return makeDir(node[name], `${path}${name}/`);
        },
        async getFileHandle(name, opts = {}) {
            calls.push(['getFileHandle', `${path}${name}`, !!opts.create]);
            if (name in node) {
                if (node[name] !== 'file') throw domError('TypeMismatchError');
                return makeFile(`${path}${name}`);
            }
            if (!opts.create) throw domError('NotFoundError');
            node[name] = 'file';
            return makeFile(`${path}${name}`);
        },
    });
    return { root: makeDir(tree, ''), tree, calls };
}

test('keyToPathSegments keeps the folder structure and only collapses empty segments', async () => {
    const { env, svc } = await setup();
    try {
        assert.deepEqual(svc.keyToPathSegments('a/b/c.txt'), ['a', 'b', 'c.txt']);
        assert.deepEqual(svc.keyToPathSegments('a//b'), ['a', 'b']);
        assert.deepEqual(svc.keyToPathSegments('/leading/slash.txt'), ['leading', 'slash.txt']);
        // Common, legitimate shapes must keep working as-is.
        assert.deepEqual(svc.keyToPathSegments('logs/2026-09-18_10-00-00Z.log'), ['logs', '2026-09-18_10-00-00Z.log']);
        assert.deepEqual(svc.keyToPathSegments('.gitignore'), ['.gitignore'], 'dotfiles are valid (hidden is a separate policy)');
        assert.deepEqual(svc.keyToPathSegments('sp ace/über.txt'), ['sp ace', 'über.txt']);
        assert.deepEqual(svc.keyToPathSegments("it's (v2) [final] #1 100%.txt"), ["it's (v2) [final] #1 100%.txt"], 'punctuation the file system does allow');
    } finally {
        env.uninstall();
    }
});

test('keyToPathSegments refuses every segment shape that could escape, alias or confuse a name', async () => {
    const { env, svc } = await setup();
    try {
        const unsafe = (key) => assert.throws(() => svc.keyToPathSegments(key), (err) => err.code === 'UnsafeKey', key);
        unsafe('../../evil.txt');
        unsafe('a/../b.txt');
        unsafe('a/./b.txt');
        unsafe('a/..');
        unsafe('dir\\file.txt'); // backslash: a separator on Windows
        unsafe('nul\u0000.txt'); // control characters
        unsafe('bell\u0007.txt');
        // Chromium refuses these on EVERY platform, not just Windows: a colon
        // key (an ISO timestamp, very common in logs) fails on macOS too, with
        // an opaque "TypeError: ... Name is not allowed". Refuse them first so
        // the row explains itself and does so before the folder is picked.
        unsafe('logs/2026-09-18T10:00:00Z.log');
        unsafe('a<b.txt');
        unsafe('a>b.txt');
        unsafe('say"hi".txt');
        unsafe('a|b.txt');
        unsafe('what?.txt');
        unsafe('star*.txt');
        unsafe('CON'); // Windows reserved device names, any case, any extension
        unsafe('com1.txt');
        unsafe('a/LPT9/b.txt');
        unsafe('package.json.'); // Windows strips it -> would write package.json
        unsafe('a/dir /b.txt'); // trailing space, same reason
        unsafe(`${'x'.repeat(256)}.txt`);
        unsafe(`${'ü'.repeat(128)}.txt`, 'limit is bytes, not characters');
        unsafe('/');
        unsafe('');
    } finally {
        env.uninstall();
    }
});

test('classifyDownloadKey flags hidden and unsafe keys statically, honoring includeHidden', async () => {
    const { env, svc } = await setup();
    try {
        assert.equal(svc.classifyDownloadKey('a/b.txt'), null);
        assert.equal(svc.classifyDownloadKey('.git/hooks/post-checkout'), 'Hidden');
        assert.equal(svc.classifyDownloadKey('proj/.vscode/tasks.json'), 'Hidden');
        assert.equal(svc.classifyDownloadKey('proj/.env'), 'Hidden');
        assert.equal(svc.classifyDownloadKey('proj/.env', { includeHidden: true }), null);
        assert.equal(svc.classifyDownloadKey('../evil.txt'), 'UnsafeKey');
        assert.equal(svc.classifyDownloadKey('../evil.txt', { includeHidden: true }), 'UnsafeKey', 'includeHidden never unlocks unsafe keys');
        assert.equal(svc.isHiddenPath(['a', '.b', 'c']), true);
        assert.equal(svc.isHiddenPath(['a', 'b.c']), false);
    } finally {
        env.uninstall();
    }
});

test('openWritableForKey recreates the folder structure for a new file', async () => {
    const { env, svc } = await setup();
    try {
        const { root, tree, calls } = fakeDirectory();
        const writable = await svc.openWritableForKey(root, 'photos/2026/cat.png');
        assert.equal(writable.path, 'photos/2026/cat.png');
        assert.deepEqual(tree, { photos: { 2026: { 'cat.png': 'file' } } });
        assert.deepEqual(calls, [
            ['getDirectoryHandle', 'photos', true],
            ['getDirectoryHandle', 'photos/2026', true],
            ['getFileHandle', 'photos/2026/cat.png', false], // the existence probe
            ['getFileHandle', 'photos/2026/cat.png', true],
            ['createWritable', 'photos/2026/cat.png'],
        ]);
    } finally {
        env.uninstall();
    }
});

test('openWritableForKey refuses an unsafe key before touching the disk', async () => {
    const { env, svc } = await setup();
    try {
        const { root, tree, calls } = fakeDirectory();
        // Today's code would create a/b/ and only then fail on '..'.
        await assert.rejects(() => svc.openWritableForKey(root, 'a/b/../evil.txt'), (err) => err.code === 'UnsafeKey');
        await assert.rejects(() => svc.openWritableForKey(root, '../../evil.txt'), (err) => err.code === 'UnsafeKey');
        assert.deepEqual(calls, [], 'no handle call at all');
        assert.deepEqual(tree, {}, 'nothing created');
    } finally {
        env.uninstall();
    }
});

test('openWritableForKey skips a file that already exists unless replaceExisting is set', async () => {
    const { env, svc } = await setup();
    try {
        const { root, calls } = fakeDirectory({ proj: { 'package.json': 'file' } });

        await assert.rejects(
            () => svc.openWritableForKey(root, 'proj/package.json'),
            (err) => err.code === 'Exists' && /already exists/.test(err.message),
        );
        assert.equal(calls.some((c) => c[0] === 'createWritable'), false, 'no writable was opened');
        assert.equal(calls.some((c) => c[0] === 'getFileHandle' && c[2] === true), false, 'no create call');

        calls.length = 0;
        const writable = await svc.openWritableForKey(root, 'proj/package.json', { replaceExisting: true });
        assert.equal(writable.path, 'proj/package.json');
        assert.deepEqual(calls.at(-1), ['createWritable', 'proj/package.json']);
    } finally {
        env.uninstall();
    }
});

test('openWritableForKey skips hidden paths without creating their directories unless includeHidden is set', async () => {
    const { env, svc } = await setup();
    try {
        // The finding's scenario: a NEW hook file inside an EXISTING .git.
        // No pre-existence check would catch it; the hidden policy does.
        const { root, tree, calls } = fakeDirectory({ proj: { '.git': { hooks: {} } } });

        await assert.rejects(
            () => svc.openWritableForKey(root, 'proj/.git/hooks/post-checkout'),
            (err) => err.code === 'Hidden',
        );
        await assert.rejects(
            () => svc.openWritableForKey(root, 'proj/.vscode/tasks.json'),
            (err) => err.code === 'Hidden',
        );
        assert.deepEqual(calls, [], 'refused before any handle call');
        assert.deepEqual(tree, { proj: { '.git': { hooks: {} } } }, 'no .vscode created, no hook created');

        const writable = await svc.openWritableForKey(root, 'proj/.git/hooks/post-checkout', { includeHidden: true });
        assert.equal(writable.path, 'proj/.git/hooks/post-checkout');
    } finally {
        env.uninstall();
    }
});

// Belt and braces for names our own validation lets through: Chromium answers
// a name it will not accept with a bare TypeError, which would otherwise reach
// the user as "Failed: TypeError".
test('openWritableForKey reports a name the browser refuses as UnsafeKey, not a raw TypeError', async () => {
    const { env, svc } = await setup();
    try {
        const typeError = () => Object.assign(new Error('Name is not allowed.'), { name: 'TypeError' });

        // Refused at the file position...
        await assert.rejects(
            () => svc.openWritableForKey({
                async getFileHandle() { throw typeError(); },
            }, 'odd-name.txt'),
            (err) => err.code === 'UnsafeKey' && /will not accept this name/.test(err.message),
        );

        // ...and at a folder position.
        await assert.rejects(
            () => svc.openWritableForKey({
                async getDirectoryHandle() { throw typeError(); },
            }, 'odd-folder/file.txt'),
            (err) => err.code === 'UnsafeKey',
        );

        // A fetch failure is ALSO a TypeError, and must not be relabelled as a
        // bad name -- only the handle calls are wrapped.
        const fetchFail = Object.assign(new Error('Failed to fetch'), { name: 'TypeError' });
        assert.equal(fetchFail.code, undefined);
    } finally {
        env.uninstall();
    }
});

test('openWritableForKey surfaces a file/folder clash as TypeMismatchError and writes nothing', async () => {
    const { env, svc } = await setup();
    try {
        const { root, calls } = fakeDirectory({ 'package.json': 'file', src: {} });
        // A directory segment that is a local file...
        await assert.rejects(
            () => svc.openWritableForKey(root, 'package.json/x.txt'),
            (err) => err.name === 'TypeMismatchError',
        );
        // ...and a filename that is a local directory.
        await assert.rejects(
            () => svc.openWritableForKey(root, 'src'),
            (err) => err.name === 'TypeMismatchError',
        );
        assert.equal(calls.some((c) => c[0] === 'createWritable'), false);
    } finally {
        env.uninstall();
    }
});

test('streamObjectToWritable falls back to a buffered write without a streaming body', async () => {
    const { fake, env, svc } = await setup();
    try {
        fake.presignUrl = () => 'https://presigned.invalid/object';
        const payload = new Uint8Array([9, 8, 7]);
        env.route('https://presigned.invalid/object', {
            ok: true,
            status: 200,
            headers: { get: (h) => (h === 'content-length' ? '3' : null) },
            // No .body at all -> the arrayBuffer fallback path.
            arrayBuffer: async () => payload.buffer,
        });

        const written = [];
        const writable = new WritableStream({
            write(chunk) {
                written.push(...chunk);
            },
        });
        const progress = [];

        await svc.streamObjectToWritable({
            Bucket: 'b',
            Key: 'k',
            size: undefined, // total comes from the content-length header
            writable,
            onProgress: (loaded, total) => progress.push([loaded, total]),
        });

        assert.deepEqual(written, [9, 8, 7]);
        assert.deepEqual(progress, [[3, 3]]);
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// Object URL helpers (copy-to-clipboard; pure, no request)
// ---------------------------------------------------------------------------

test('encodeKeyForUrl encodes each segment and the five extra characters, keeping slashes', async () => {
    const { svc, env } = await setup();
    try {
        assert.equal(svc.encodeKeyForUrl('plain.txt'), 'plain.txt');
        assert.equal(svc.encodeKeyForUrl('a/b/c.txt'), 'a/b/c.txt');
        assert.equal(svc.encodeKeyForUrl('a b#c?d+e&f=g'), 'a%20b%23c%3Fd%2Be%26f%3Dg');
        assert.equal(svc.encodeKeyForUrl('über.txt'), '%C3%BCber.txt');
        assert.equal(svc.encodeKeyForUrl("!'()*"), '%21%27%28%29%2A');
    } finally {
        env.uninstall();
    }
});

test('s3EndpointHost switches to .com.cn for China regions', async () => {
    const { svc, env } = await setup();
    try {
        assert.equal(svc.s3EndpointHost('us-east-1'), 's3.us-east-1.amazonaws.com');
        assert.equal(svc.s3EndpointHost('cn-northwest-1'), 's3.cn-northwest-1.amazonaws.com.cn');
    } finally {
        env.uninstall();
    }
});

test('objectUrl is virtual-hosted by default and path-style for dotted buckets', async () => {
    const { svc, env } = await setup();
    try {
        assert.equal(
            svc.objectUrl('my-bucket', 'a/b c.txt', 'us-east-1'),
            'https://my-bucket.s3.us-east-1.amazonaws.com/a/b%20c.txt',
        );
        assert.equal(
            svc.objectUrl('my.dotted.bucket', 'k.txt', 'eu-west-1'),
            'https://s3.eu-west-1.amazonaws.com/my.dotted.bucket/k.txt',
        );
        assert.equal(
            svc.objectUrl('cn-bucket', 'k.txt', 'cn-north-1'),
            'https://cn-bucket.s3.cn-north-1.amazonaws.com.cn/k.txt',
        );
    } finally {
        env.uninstall();
    }
});

test('objectUrl defaults the region to the active session region', async () => {
    const { svc, env } = await setup();
    try {
        // setup() set the session region to eu-central-1.
        assert.equal(svc.objectUrl('b', 'k'), 'https://b.s3.eu-central-1.amazonaws.com/k');
    } finally {
        env.uninstall();
    }
});

test('s3Uri keeps the key raw', async () => {
    const { svc, env } = await setup();
    try {
        assert.equal(svc.s3Uri('my-bucket', 'a/b c#d.txt'), 's3://my-bucket/a/b c#d.txt');
    } finally {
        env.uninstall();
    }
});

// ---------------------------------------------------------------------------
// MFA session credentials
// ---------------------------------------------------------------------------

test('getMfaSessionCredentials says so when no MFA device is registered', async () => {
    const { fake, env, svc } = await setup();
    try {
        for (const answer of [{ MFADevices: [] }, {}]) {
            fake.on('ListMFADevicesCommand', answer);
            await assert.rejects(
                () => svc.getMfaSessionCredentials({ tokenCode: '123456' }),
                { name: 'Error', message: 'No MFA device is registered for these access keys.' },
            );
        }
        assert.equal(fake.callsOf('GetSessionTokenCommand').length, 0, 'no code is spent without a device');
    } finally {
        env.uninstall();
    }
});

test('getMfaSessionCredentials builds its IAM and STS clients with the known clock offset', async () => {
    const { fake, env, svc } = await setup();
    try {
        svc.awsState.setSystemClockOffset(120000);
        fake.on('ListMFADevicesCommand', { MFADevices: [{ SerialNumber: 'arn:aws:iam::111122223333:mfa/explorer-user' }] });
        fake.on('GetSessionTokenCommand', {
            Credentials: { AccessKeyId: 'ASIAMFA', SecretAccessKey: 'mfa-secret', SessionToken: 'mfa-token', Expiration: new Date() },
        });

        await svc.getMfaSessionCredentials({ tokenCode: '123456', region: 'eu-west-1', credentials: CREDS });

        assert.equal(fake.clientConfigs.iam.at(-1).systemClockOffset, 120000);
        assert.equal(fake.clientConfigs.sts.at(-1).systemClockOffset, 120000);
    } finally {
        env.uninstall();
    }
});
