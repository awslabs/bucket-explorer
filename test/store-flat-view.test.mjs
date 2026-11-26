// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Flat view hides zero-byte folder markers; folder view keeps them (app/store.js refresh()).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAwsSdk } from './helpers/fake-aws-sdk.mjs';
import { installBrowserEnv, freshImport } from './helpers/browser-env.mjs';

const fake = createFakeAwsSdk();

async function setupStore() {
    fake.reset();
    const env = installBrowserEnv({ sdk: fake.sdk });
    const store = await freshImport('store.js');
    store.state.settings.bucket = 'my-bucket';
    store.state.settings.prefix = '';
    return { env, store };
}

const keys = (store) => store.state.view.objects.map((o) => o.key);

test('flat view drops a top-level marker and keeps the real objects', async () => {
    const { env, store } = await setupStore();
    try {
        store.state.settings.delimiter = '';
        fake.on('ListObjectsCommand', {
            Contents: [{ Key: 'a/' }, { Key: 'a/x.txt' }, { Key: 'b.txt' }],
            CommonPrefixes: [],
            IsTruncated: false,
        });

        await store.refresh();

        assert.deepEqual(keys(store), ['a/x.txt', 'b.txt']);
        assert.equal(store.state.view.objectCount, 2);
        assert.ok(!store.state.view.objects.some((o) => o.isFolder), 'no folder rows in flat view');
    } finally {
        env.uninstall();
    }
});

test('folder view still shows the CommonPrefixes folder row', async () => {
    const { env, store } = await setupStore();
    try {
        store.state.settings.delimiter = '/';
        fake.on('ListObjectsCommand', {
            CommonPrefixes: [{ Prefix: 'a/' }],
            Contents: [{ Key: 'b.txt' }],
            IsTruncated: false,
        });

        await store.refresh();

        const folder = store.state.view.objects.find((o) => o.key === 'a/');
        assert.ok(folder && folder.isFolder === true, 'a/ renders as a folder');
        assert.ok(store.state.view.objects.some((o) => o.key === 'b.txt'), 'b.txt is listed');
        assert.equal(store.state.view.objectCount, 2);
    } finally {
        env.uninstall();
    }
});

test('flat view drops a nested marker too', async () => {
    const { env, store } = await setupStore();
    try {
        store.state.settings.delimiter = '';
        fake.on('ListObjectsCommand', {
            Contents: [{ Key: 'foo/bar/' }, { Key: 'foo/bar/f.txt' }],
            CommonPrefixes: [],
            IsTruncated: false,
        });

        await store.refresh();

        assert.deepEqual(keys(store), ['foo/bar/f.txt']);
        assert.equal(store.state.view.objectCount, 1);
    } finally {
        env.uninstall();
    }
});

test('flat view drops a marker that is the last key of a truncated page', async () => {
    const { env, store } = await setupStore();
    try {
        store.state.settings.delimiter = '';
        // Page 1 ends on a marker key; the resume marker must still advance to it.
        fake.on('ListObjectsCommand', (input) => (input.Marker === 'z/'
            ? { Contents: [{ Key: 'b.txt' }], CommonPrefixes: [], IsTruncated: false }
            : { Contents: [{ Key: 'a.txt' }, { Key: 'z/' }], CommonPrefixes: [], IsTruncated: true }));

        await store.refresh();

        assert.deepEqual(keys(store), ['a.txt', 'b.txt']);
        assert.equal(store.state.view.objectCount, 2);
        const calls = fake.inputsOf('ListObjectsCommand');
        assert.equal(calls.length, 2, 'both pages were listed');
        assert.equal(calls[1].Marker, 'z/', 'the second page resumes after the marker key');
    } finally {
        env.uninstall();
    }
});
