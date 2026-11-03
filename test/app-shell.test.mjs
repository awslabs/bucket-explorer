// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// The root component's toolbar (app/App.js): the sign-out control.
//
// The button used to be gated on a persisted session (`v-if="hasPersistedSession"`),
// which made it unreachable in the default deployment (no config.json), where
// nothing is ever persisted -- so there was no way to clear the applied
// credentials from the page. The credentials live in memory for the life of
// the page either way, so the button must be there whenever a bucket is open.
//
// Same technique as object-table.test.mjs: no Vue. The template is inspected
// as a string for the gate, and the method is called with a fake `this`.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAwsSdk } from './helpers/fake-aws-sdk.mjs';
import { installBrowserEnv, appUrl } from './helpers/browser-env.mjs';

const fake = createFakeAwsSdk();
const env = installBrowserEnv({ sdk: fake.sdk });
const { state } = await import(appUrl('store.js'));
const { default: App } = await import(appUrl('App.js'));

test.after(() => env.uninstall());

// The sign-out <button ...> element, as one string, so its attributes can be checked.
function signOutElement() {
    const m = App.template.match(/<button[^>]*title="Sign out"[^>]*>/);
    assert.ok(m, 'the toolbar has a Sign out control');
    return m[0];
}

test('the sign-out control is not gated on a persisted session', () => {
    const el = signOutElement();
    assert.doesNotMatch(el, /v-if=/, `sign-out must render whenever the toolbar does, got: ${el}`);
    assert.doesNotMatch(el, /v-show=/, el);
    assert.match(el, /@click="doSignOut\(\)"/);
    // The old gate's computed is gone too, so it cannot quietly come back.
    assert.equal(App.computed.hasPersistedSession, undefined);
});

test('the toolbar (and so sign-out) is shown exactly when a bucket is open', () => {
    // The enclosing toolbar is what conditions the button: no bucket, no
    // credentials applied, nothing to sign out of.
    assert.match(App.template, /<div class="be-toolbar" v-if="view\.active">/);
});

test('doSignOut clears the session and returns the user to Settings', () => {
    state.view.active = true;
    state.settings.cred = { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'shell-secret', sessionToken: '' };
    const vm = { ...App.methods, state, modal: null };

    vm.doSignOut();

    assert.equal(state.view.active, false);
    assert.deepEqual(state.settings.cred, { accessKeyId: '', secretAccessKey: '', sessionToken: '' });
    assert.equal(vm.modal, 'settings', 'the Settings dialog is reopened so the user can sign in again');
});
