// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Dialog layout. Bootstrap's modal-dialog-scrollable caps .modal-content at
// the window height (overflow: hidden) and scrolls only .modal-body, which
// works only when header, body and footer are DIRECT children of
// .modal-content. Settings once wrapped them in <form><fieldset>, so on a
// short window its footer -- and the Open bucket button -- was clipped with
// no way to scroll to it. A form that submits is itself the .modal-content.
//
// Template strings are inspected, as in app-shell.test.mjs; no Vue, no DOM.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAwsSdk } from './helpers/fake-aws-sdk.mjs';
import { installBrowserEnv, appUrl } from './helpers/browser-env.mjs';

const fake = createFakeAwsSdk();
const env = installBrowserEnv({ sdk: fake.sdk });

const NAMES = ['SettingsModal', 'AddFolderModal', 'InfoModal', 'UploadModal', 'DownloadModal', 'TrashModal'];
const modals = {};
for (const name of NAMES) {
    modals[name] = (await import(appUrl(`components/${name}.js`))).default;
}

test.after(() => env.uninstall());

for (const name of NAMES) {
    test(`${name}: scrollable, with header, body and footer directly inside .modal-content`, () => {
        const t = modals[name].template;
        assert.match(t, /class="modal-dialog[^"]*\bmodal-dialog-scrollable\b/, 'the body scrolls, header and footer stay');
        assert.equal((t.match(/class="modal-content"/g) || []).length, 1, 'exactly one .modal-content');
        // The first element inside .modal-content is the header: no wrapper.
        assert.match(t, /class="modal-content"[^>]*>\s*<div class="modal-header[\s"]/, 'nothing between .modal-content and the header');
        assert.doesNotMatch(t, /<fieldset/, 'a fieldset wrapper breaks the flex layout');
        for (const part of ['modal-header', 'modal-body', 'modal-footer']) {
            assert.equal((t.match(new RegExp(`class="${part}[\\s"]`, 'g')) || []).length, 1, `one ${part}`);
        }
    });
}

test('dialogs that submit use the <form> itself as .modal-content', () => {
    for (const name of ['SettingsModal', 'AddFolderModal']) {
        const t = modals[name].template;
        assert.match(t, /<form class="modal-content" @submit\.prevent="onSubmit">/, name);
        assert.equal((t.match(/<form\b/g) || []).length, 1, `${name}: one form`);
        // The submit button sits in the footer, inside that form.
        assert.match(t, /<div class="modal-footer">[\s\S]*type="submit"[\s\S]*<\/form>/, `${name}: submit inside the form`);
    }
});

test('transfer dialogs size the progress bar with barWidth() and show the message as a tooltip', () => {
    for (const name of ['UploadModal', 'DownloadModal']) {
        const bars = modals[name].template.match(/<span class="progress-bar"[^>]*>/g) || [];
        assert.equal(bars.length, 1, `${name}: one progress bar`);
        assert.match(bars[0], /:style="\{ width: barWidth\(row\) \+ '%' \}"/, `${name}: width from barWidth()`);
        assert.match(bars[0], /:title="row\.message \|\| null"/, `${name}: tooltip`);
    }
});
