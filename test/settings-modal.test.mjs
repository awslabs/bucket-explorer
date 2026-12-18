// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// The Settings dialog's bucket check (app/components/SettingsModal.js): the
// status line under the bucket field.
//
// The service decides what a check can learn (see the probeBucket tests in
// s3-service.test.mjs); these pin WHEN the dialog lets one happen and what it
// shows. The check is a signed request, so the guards matter as much as the
// result: nothing is sent for an invalid name, incomplete credentials or MFA
// mode, nothing twice for the same inputs, and a late answer for inputs the
// form no longer holds is dropped instead of painting the wrong colour.
//
// Same technique as download-modal.test.mjs: no Vue. data() defaults, the
// methods, and every computed exposed as a live getter on a fake `this`. The
// component, store and service share one `state` and one fake SDK (no
// freshImport). Watchers are not wired up, so tests call the methods the
// watchers and event handlers call.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAwsSdk } from './helpers/fake-aws-sdk.mjs';
import { installBrowserEnv, appUrl } from './helpers/browser-env.mjs';

const fake = createFakeAwsSdk();
const env = installBrowserEnv({ sdk: fake.sdk });
const { state } = await import(appUrl('store.js'));
const { default: SettingsModal, CHECK_DEBOUNCE_MS } = await import(appUrl('components/SettingsModal.js'));

test.after(() => env.uninstall());

const KEY_ID = 'FORMKEYIDPROBE0001';
const SECRET = 'form-secret'.padEnd(40, 'x');

function mountModal() {
    const vm = { ...SettingsModal.data(), ...SettingsModal.methods, state };
    for (const [name, fn] of Object.entries(SettingsModal.computed)) {
        Object.defineProperty(vm, name, { get: () => fn.call(vm), enumerable: true });
    }
    return vm;
}

function awsError(name, status) {
    const err = new Error(name);
    err.name = name;
    if (status) err.$metadata = { httpStatusCode: status };
    return err;
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

const listCalls = () => fake.calls.filter((c) => c.command === 'ListObjectsCommand');

beforeEach(() => {
    fake.reset();
    Object.assign(state.settings, {
        auth: 'auth',
        allowAccessKeys: true,
        region: 'eu-west-1',
        bucket: '',
        entered_bucket: 'my-bucket',
        selected_bucket: '',
        buckets: [],
        delimiter: '/',
        prefix: '',
        cred: { accessKeyId: KEY_ID, secretAccessKey: SECRET, sessionToken: '' },
        mfa: { use: 'no', code: '' },
    });
    Object.assign(state.oidc, { busy: false, signedIn: false, error: null });
});

// ---------------------------------------------------------------------------
// Nothing is sent until there is something sound to check
// ---------------------------------------------------------------------------

test('an invalid name shows nothing while typing, red after leaving the field, and blocks Open bucket', async () => {
    state.settings.entered_bucket = 'My_Bucket';
    const vm = mountModal();

    assert.equal(vm.bucketStatus, null, 'no red while the user is still typing');
    assert.equal(vm.checkKey, null);

    vm.onBucketBlur();
    assert.equal(vm.bucketStatus.kind, 'danger');
    assert.match(vm.bucketStatus.text, /^Not a valid bucket name: it must be lowercase\.$/);
    assert.equal(vm.bucketFieldClass, 'is-invalid');
    assert.equal(vm.canSubmit, false, 'a name S3 can never accept disables Open bucket');
    assert.equal(vm.checkTimer, null, 'no check is scheduled');

    await vm.runCheck();
    assert.equal(listCalls().length, 0, 'and none is sent');
});

test('incomplete credentials, MFA mode and a pending OIDC sign-in each wait, without a request', async () => {
    const vm = mountModal();

    state.settings.cred.secretAccessKey = SECRET.slice(0, 20); // still being typed
    assert.equal(vm.checkCredentials, null);
    assert.equal(vm.bucketStatus.kind, 'neutral');
    assert.match(vm.bucketStatus.text, /once the credentials are entered/);

    state.settings.cred.secretAccessKey = SECRET;
    state.settings.cred.accessKeyId = 'akia-lowercase'; // not an access key ID shape
    assert.equal(vm.checkCredentials, null);

    state.settings.cred.accessKeyId = KEY_ID;
    state.settings.auth = 'temp'; // temporary credentials need the session token too
    assert.equal(vm.checkCredentials, null);

    state.settings.auth = 'auth';
    state.settings.mfa.use = 'yes';
    assert.equal(vm.checkCredentials, null, 'the MFA code is not spent on a probe');
    assert.match(vm.bucketStatus.text, /Checked when you open the bucket/);

    state.settings.mfa.use = 'no';
    state.settings.auth = 'oidc';
    assert.match(vm.bucketStatus.text, /once you are signed in/);

    vm.scheduleCheck(0);
    await vm.runCheck();
    assert.equal(vm.checkTimer, null);
    assert.equal(listCalls().length, 0);
});

// ---------------------------------------------------------------------------
// What a check shows
// ---------------------------------------------------------------------------

test('a reachable bucket turns green, naming the region', async () => {
    fake.on('ListObjectsCommand', { Contents: [] });
    state.settings.prefix = 'photos/';
    const vm = mountModal();

    await vm.runCheck();

    assert.equal(listCalls().length, 1);
    assert.deepEqual(listCalls()[0].input, { Bucket: 'my-bucket', MaxKeys: 1, Prefix: 'photos/', Delimiter: '/' });
    const cfg = fake.clientConfigs.s3.at(-1);
    assert.equal(cfg.region, 'eu-west-1');
    assert.deepEqual(cfg.credentials, { accessKeyId: KEY_ID, secretAccessKey: SECRET });
    assert.deepEqual(vm.bucketStatus, {
        kind: 'ok', icon: 'fa-circle-check', text: 'Bucket found in EU (Ireland), eu-west-1.',
    });
    assert.equal(vm.bucketFieldClass, 'is-valid');
});

test('a readable refusal is amber and says why; a hidden answer is red with the possible causes', async () => {
    const vm = mountModal();

    fake.on('ListObjectsCommand', awsError('SignatureDoesNotMatch', 403));
    await vm.runCheck();
    assert.equal(vm.bucketStatus.kind, 'warn');
    assert.match(vm.bucketStatus.text, /^The bucket exists, but these credentials were refused: the secret access key does not match/);
    assert.equal(vm.bucketFieldClass, null, 'amber leaves the border alone');
    assert.equal(vm.canSubmit, true, 'advisory: Open bucket stays available');

    fake.on('ListObjectsCommand', new TypeError('Failed to fetch'));
    state.settings.entered_bucket = 'other-bucket'; // new inputs -> a new check
    await vm.runCheck();
    assert.equal(vm.bucketStatus.kind, 'danger');
    assert.equal(vm.bucketStatus.text, "Can't reach this bucket in EU (Ireland), eu-west-1.");
    assert.match(vm.bucketStatus.hint, /may not exist.*another region.*CORS/);
    assert.equal(vm.bucketFieldClass, 'is-invalid');
    assert.equal(vm.canSubmit, true, 'still advisory: Open bucket shows the real error');
});

test('a result only shows while the form still holds what was checked', async () => {
    fake.on('ListObjectsCommand', { Contents: [] });
    const vm = mountModal();
    await vm.runCheck();
    assert.equal(vm.bucketStatus.kind, 'ok');

    state.settings.entered_bucket = 'my-bucket-2'; // typing on: the green no longer applies
    assert.equal(vm.bucketStatus, null);

    state.settings.entered_bucket = 'my-bucket'; // back to the checked inputs
    assert.equal(vm.bucketStatus.kind, 'ok');

    state.settings.region = 'eu-central-1';
    assert.equal(vm.bucketStatus, null, 'a different region is a different combination');
});

// ---------------------------------------------------------------------------
// One request per combination, and no late answers
// ---------------------------------------------------------------------------

test('the same inputs are checked once; leaving the field again re-checks only a non-green result', async () => {
    const vm = mountModal();

    fake.on('ListObjectsCommand', awsError('AccessDenied', 403));
    await vm.runCheck();
    await vm.runCheck(); // e.g. a region change event without a change
    assert.equal(listCalls().length, 1, 'no second request for the same inputs');

    // An explicit action (leaving the field) re-checks a refusal: the policy
    // may just have been fixed in another tab.
    fake.on('ListObjectsCommand', { Contents: [] });
    await vm.runCheck({ force: true });
    assert.equal(listCalls().length, 2);
    assert.equal(vm.bucketStatus.kind, 'ok');

    // ...but never a green one.
    await vm.runCheck({ force: true });
    assert.equal(listCalls().length, 2);
});

test('a slow answer for inputs the form no longer holds is dropped', async () => {
    const slow = deferred();
    fake.queue('ListObjectsCommand', [() => slow.promise, { Contents: [] }]);
    const vm = mountModal();

    const first = vm.runCheck(); // my-bucket in eu-west-1, still in flight
    assert.equal(vm.bucketStatus.kind, 'neutral');
    assert.match(vm.bucketStatus.text, /^Checking the bucket in EU \(Ireland\)/);

    state.settings.region = 'eu-central-1';
    await vm.runCheck(); // the new combination answers first
    assert.equal(vm.bucketStatus.kind, 'ok');
    assert.equal(vm.bucketStatus.text, 'Bucket found in EU (Frankfurt), eu-central-1.');

    slow.reject(new TypeError('Failed to fetch')); // the old one lands late
    await first;
    assert.equal(vm.check.state, 'ok', 'the late answer did not overwrite the current one');
    assert.equal(vm.bucketStatus.kind, 'ok');
});

test('closing the dialog cancels a check in flight', async () => {
    const slow = deferred();
    fake.queue('ListObjectsCommand', [() => slow.promise]);
    const vm = mountModal();

    const pending = vm.runCheck();
    vm.cancelCheck(); // what the `show` watcher does on close
    slow.resolve({ Contents: [] });
    await pending;

    assert.notEqual(vm.check.state, 'ok', 'an answer after close is not shown');
    assert.equal(vm.checkController, null);
});

test('scheduleCheck debounces through setTimeout and runs the check when it fires', async () => {
    fake.on('ListObjectsCommand', { Contents: [] });
    const vm = mountModal();

    vm.scheduleCheck(CHECK_DEBOUNCE_MS);
    assert.notEqual(vm.checkTimer, null, 'a timer is pending');
    assert.equal(listCalls().length, 0, 'nothing is sent before it fires');

    vm.scheduleCheck(CHECK_DEBOUNCE_MS); // a further keystroke restarts it
    const restore = env.fastTimers();
    try {
        vm.scheduleCheck(0, { force: true }); // the timer fires at once
    } finally {
        restore();
    }
    // setImmediate runs after every pending microtask, so the check the timer
    // started has settled by then.
    await new Promise((r) => { setImmediate(r); });
    assert.equal(listCalls().length, 1, 'one request for the whole burst');
    assert.equal(vm.check.state, 'ok');
});

// ---------------------------------------------------------------------------
// Long-term access keys hidden unless the deployment opts in
// ---------------------------------------------------------------------------

test('a hidden long-term access-key method sends nothing to check and blocks Open bucket', async () => {
    state.settings.allowAccessKeys = false;
    state.settings.auth = 'auth'; // the method the deployment has hidden
    const vm = mountModal();

    assert.equal(vm.checkCredentials, null, 'a disabled method signs no probe');
    assert.equal(vm.canSubmit, false, 'and Open bucket is blocked');

    await vm.runCheck();
    assert.equal(listCalls().length, 0);
});

test('the auth option is gated on allowAccessKeys in the template', () => {
    assert.match(
        SettingsModal.template,
        /<option value="auth" v-if="settings\.allowAccessKeys">/,
    );
});

// ---------------------------------------------------------------------------
// A failed Open bucket is reported inside the dialog
// ---------------------------------------------------------------------------

const WRONG_CODE = 'MultiFactorAuthentication failed with invalid MFA one time pass code.';

function failMfaCode() {
    fake.on('ListMFADevicesCommand', { MFADevices: [{ SerialNumber: 'arn:aws:iam::111122223333:mfa/explorer-user' }] });
    const err = awsError('AccessDenied', 403);
    err.message = WRONG_CODE;
    fake.on('GetSessionTokenCommand', err);
}

function mountWithEmits() {
    const vm = mountModal();
    vm.emitted = [];
    vm.$emit = (name) => { vm.emitted.push(name); };
    return vm;
}

test('a failed Open bucket shows its message in the dialog, keeps it open, and clears it on the next try', async () => {
    failMfaCode();
    state.settings.mfa = { use: 'yes', code: '' };
    const vm = mountWithEmits();

    assert.equal(vm.canSubmit, false, 'an empty code cannot be submitted');
    await vm.onSubmit();
    assert.equal(fake.calls.length, 0);

    state.settings.mfa.code = '000000';
    await vm.onSubmit();

    assert.equal(vm.submitError, WRONG_CODE);
    assert.deepEqual(vm.emitted, [], 'the dialog stays open');
    assert.equal(state.view.error, null, 'not left for the object table');
    assert.match(SettingsModal.template,
        /<div v-if="submitError" class="alert alert-danger be-alert mb-3" role="alert">\s*<i class="fa fa-exclamation-circle" aria-hidden="true"><\/i>&nbsp;\{\{ submitError \}\}\s*<\/div>\s*<div class="modal-footer">/,
        'an alert right above the footer, as text (modal-layout.test.mjs pins it outside the body)');
    assert.doesNotMatch(SettingsModal.template, /v-html/);

    const pending = deferred();
    fake.queue('GetSessionTokenCommand', [() => pending.promise]);
    state.settings.mfa.code = '123456';
    const retry = vm.onSubmit();
    assert.equal(vm.submitError, null, 'cleared as soon as the next attempt starts');

    pending.resolve({
        Credentials: {
            AccessKeyId: 'ASIAMFASESSIONKEY',
            SecretAccessKey: 'mfa-session-secret',
            SessionToken: 'mfa-session-token',
            Expiration: new Date(Date.now() + 3600_000),
        },
    });
    await retry;
    assert.equal(vm.submitError, null);
    assert.deepEqual(vm.emitted, ['close']);
});

test('closing the dialog clears a failed Open bucket message', async () => {
    failMfaCode();
    state.settings.mfa = { use: 'yes', code: '000000' };
    const vm = mountWithEmits();

    await vm.onSubmit();
    assert.equal(vm.submitError, WRONG_CODE);

    SettingsModal.watch.show.call(vm, false);
    assert.equal(vm.submitError, null);
});
