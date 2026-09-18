// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// The object table's click-to-open path (app/components/ObjectTable.js).
//
// The service layer pins the response Content-Type (see the getSignedOpenUrl
// tests in s3-service.test.mjs); this pins that a row click actually goes
// through that path. A row click is the only affordance the table offers for
// an object, so a caller that presigned a bare GET here would hand the browser
// the uploader's stored Content-Type and re-open the finding this guards.
//
// No Vue: Options-API methods are plain functions, so they are invoked with a
// fake `this`. The component, the store and the service are imported WITHOUT
// freshImport on purpose -- a cache-busted copy would hold a different `state`
// instance than the one this test mutates, and s3-service reads window.AwsSdk
// once at import time, so the fake is installed first and reused.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAwsSdk } from './helpers/fake-aws-sdk.mjs';
import { installBrowserEnv, appUrl } from './helpers/browser-env.mjs';

const fake = createFakeAwsSdk();
const env = installBrowserEnv({ sdk: fake.sdk });
const { state } = await import(appUrl('store.js'));
const svc = await import(appUrl('s3-service.js'));
const { default: ObjectTable } = await import(appUrl('components/ObjectTable.js'));

test.after(() => env.uninstall());

// A stand-in for the component instance: methods bound to an object that
// carries the same module-level `state` the real component reads.
function mountTable() {
    return { ...ObjectTable.methods, state };
}

test('clicking an object row presigns through getSignedOpenUrl and opens it noopener', async () => {
    fake.reset();
    env.openedWindows.length = 0;
    svc.awsState.update({
        region: 'eu-central-1',
        credentials: { accessKeyId: 'ASIATABLETEST', secretAccessKey: 'table-secret', sessionToken: 'table-token' },
    });
    state.view.bucket = 'my-bucket';
    state.view.error = null;

    const table = mountTable();
    // onRowClick fires the open without awaiting it (a click handler); capture
    // the promise so the assertions run after the presign has happened.
    let opened = null;
    let pending = null;
    const realOpen = table.openObject;
    table.openObject = (row) => {
        opened = row;
        pending = realOpen.call(table, row);
        return pending;
    };

    // What an attacker would upload: the stored Content-Type is text/html.
    const row = { key: 'uploads/evil.html', isFolder: false };
    table.onRowClick(row);
    assert.equal(opened, row, 'a non-folder row click goes to openObject');
    await pending;

    assert.equal(fake.presignCalls.length, 1);
    const call = fake.presignCalls[0];
    assert.equal(call.command, 'GetObjectCommand');
    assert.equal(call.options.expiresIn, svc.PRESIGN_TTL.open);
    // The uploader's Content-Type never reaches the browser: markup is shown
    // as source, and the disposition is explicit.
    assert.equal(call.input.ResponseContentType, 'text/plain; charset=utf-8');
    assert.equal(call.input.ResponseContentDisposition, 'inline; filename="uploads_evil.html"');

    assert.equal(env.openedWindows.length, 1);
    const popup = env.openedWindows[0];
    assert.ok(popup.url.startsWith('https://presigned.invalid/'));
    assert.equal(popup.name, '_blank');
    assert.equal(popup.features, 'noopener,noreferrer');
    assert.equal(state.view.error, null);
});
