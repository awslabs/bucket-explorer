// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Evaluates the built IIFE bundle in a browser-like global and confirms the
// expected named exports under each namespace. Catches accidental tree-shake
// issues without needing a real browser.
import { readFileSync } from 'node:fs';

const code = readFileSync(new URL('../vendor/aws-sdk-bundle.js', import.meta.url), 'utf8');
const fn = new Function('window', 'self', code + '; return AwsSdk;');
const sdk = fn({}, {});

const expected = {
    S3: [
        'S3Client',
        'ListObjectsCommand',
        'ListObjectsV2Command',
        'HeadBucketCommand',
        'HeadObjectCommand',
        'PutObjectCommand',
        'GetObjectCommand',
        'GetBucketPolicyCommand',
        'GetBucketCorsCommand',
        'GetBucketVersioningCommand',
        'DeleteObjectsCommand',
    ],
    IAM: ['IAMClient', 'ListMFADevicesCommand'],
    STS: ['STSClient', 'GetSessionTokenCommand', 'AssumeRoleWithWebIdentityCommand'],
    LibStorage: ['Upload'],
    S3Presigner: ['getSignedUrl'],
    CognitoIdentity: [
        'CognitoIdentityClient',
        'GetIdCommand',
        'GetCredentialsForIdentityCommand',
    ],
};

const missing = [];
for (const [ns, members] of Object.entries(expected)) {
    if (!sdk[ns]) {
        missing.push(`${ns} (namespace)`);
        continue;
    }
    for (const m of members) {
        if (typeof sdk[ns][m] !== 'function') missing.push(`${ns}.${m}`);
    }
}

if (missing.length) {
    console.error('Missing exports:', missing.join(', '));
    process.exit(1);
}
console.log('OK. All expected exports present.');
