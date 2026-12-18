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
import { readFileSync } from 'node:fs';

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

const VOID_TAGS = new Set(['input', 'br', 'img', 'hr']);

function directChildren(template, openTag) {
    const from = template.indexOf(openTag);
    assert.notEqual(from, -1, `${openTag} not found`);
    const children = [];
    let depth = 0;
    for (const [tag, closing, name, attrs] of template.slice(from).matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g)) {
        if (closing) {
            depth -= 1;
            if (depth === 0) break;
            continue;
        }
        if (depth === 1) children.push(tag);
        if (!attrs.endsWith('/') && !VOID_TAGS.has(name)) depth += 1;
    }
    return children;
}

const classOf = (tag) => (tag.match(/\bclass="([^"]*)"/) || [])[1] || '';

test('Settings: a failed Open bucket alert sits between the scrolling body and the footer', () => {
    const t = modals.SettingsModal.template;
    const children = directChildren(t, '<form class="modal-content"');
    assert.deepEqual(children.map((c) => classOf(c).split(' ')[0]), ['modal-header', 'modal-body', 'alert', 'modal-footer'],
        'the alert is a sibling of .modal-body, so it never scrolls out of view');
    assert.match(children[2], /v-if="submitError"/);
    assert.match(children[2], /role="alert"/);

    const footer = directChildren(t, '<div class="modal-footer">');
    assert.deepEqual(footer.map(classOf), ['btn btn-secondary', 'btn btn-primary'], 'the footer still holds only Cancel and Open bucket');
});

test('Settings: a long sign-in error scrolls inside its alert, so the footer stays in the dialog', () => {
    const css = readFileSync(new URL('../explorer.css', import.meta.url), 'utf8');
    assert.match(css, /\n\.modal-content > \.modal-body \{\s*flex-shrink: 1000000;\s*\}/, 'the body gives up its height first');
    assert.match(css, /\n\.modal-content > \.be-alert \{\s*overflow-y: auto;\s*\}/, 'then the alert scrolls its text');
});
