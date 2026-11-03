// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Download modal: expands the selected objects/folders into a flat list of
// objects (folders recursed fully), then downloads them. Mirrors the
// UploadModal pattern. Objects are read from state.download.objects (captured
// when opened).
//
// Two strategies (see s3-service.js downloadSupportsFileSystem):
//   - Chromium based browsers: the user picks a destination folder once (showDirectoryPicker),
//     then each object is streamed straight to disk with a per-file progress
//     bar, preserving the object key's folder structure.
//   - Non-Chromium based browsers: each object is downloaded by the browsers native download mechanism (no
//     in-app progress); the row shows "Sent to browser".
//
// Local names are relative to the folder being browsed when the dialog opened
// (state.view.prefix): browsing photos/2026/ and downloading cat.png gives
// cat.png, not photos/2026/cat.png. Each row carries both: `fullkey` is what
// S3 is asked for, `localKey` is what is written (or, on the native path,
// flattened into the filename). See relativeKey() in s3-service.js.
//
// On the Chromium path the object names decide what gets written into the
// folder the user picked - and whoever uploaded to the bucket chose those
// names. So each file is checked before it is saved (openWritableForKey in
// s3-service.js): unsafe names are refused, hidden files and names that are
// already in the folder are skipped unless the user ticks the matching box.
// What we can tell from the name alone is shown in the list right away, so the
// user sees what will be skipped before picking a folder.

import { state } from '../store.js';
import {
    expandSelectionToObjects, streamObjectToWritable, nativeDownloadObject,
    openWritableForKey, classifyDownloadKey, keyRequestableInBrowser, relativeKey,
    downloadSupportsFileSystem, bytesToSize, normalizeAwsError,
} from '../s3-service.js';

const CONCURRENCY = 3;
const NATIVE_GAP_MS = 700; // space native anchor-triggered downloads. If not provided, sometimes donloads are failing before they actually began

// Messages for the quasi "fail-closed" outcomes of the Streaming/File System Access path.
const SKIP_MESSAGES = {
    UnsafeKey: 'Unsafe name - skipped',
    Hidden: 'Hidden - skipped',
    Exists: 'Exists - skipped',
    // A browser resolves "." and ".." away before sending the request, so the
    // pre-signed URL no longer matches what was signed. Nothing to be done -
    // say so instead of sending the user to an S3 error page.
    UnrequestableKey: 'Name cannot be downloaded in a browser - skipped',
};

export default {
    props: { show: { type: Boolean, default: false } },
    emits: ['close'],
    data() {
        return {
            rows: [],
            preparing: false,
            prepareError: null,
            downloading: false,
            completed: false,
            cancelled: false,
            controllers: [],
            pickError: null,
            fsSupported: downloadSupportsFileSystem(),
            // Streaming/FSA path only. Both defaults are off: replacing a
            // local file or writing dotfiles into the granted folder must be
            // an explicit choice
            replaceExisting: false,
            includeHidden: false,
            destName: '', // name of the picked directory, once picked
            // The folder being browsed when the dialog opened; local names
            // are relative to it. Captured in prepare() so a navigation
            // behind the dialog cannot change what is written.
            basePrefix: '',
        };
    },
    computed: {
        title() { return state.view.bucket; },
        // One entry per row: why it will be skipped, or null if it will be
        // saved. Updates itself when the hidden-files box is ticked. We cannot
        // say yet whether a file is already there - that needs the folder.
        skipReasons() {
            return this.rows.map((row) => {
                // Applies to both strategies: no browser can fetch this key.
                // This is about the request, so it looks at the full key.
                if (!keyRequestableInBrowser(row.fullkey)) return 'UnrequestableKey';
                if (!this.fsSupported) return null;
                // This is about what gets written, so it looks at the local path.
                return classifyDownloadKey(row.localKey, { includeHidden: this.includeHidden });
            });
        },
        writableCount() {
            return this.skipReasons.filter((r) => r === null).length;
        },
        flaggedCount() {
            return this.rows.length - this.writableCount;
        },
        savedCount() {
            return this.rows.filter((r) => r.status === 'done' || r.status === 'native').length;
        },
        skippedCount() {
            return this.rows.filter((r) => r.status === 'skipped').length;
        },
        failedCount() {
            return this.rows.filter((r) => r.status === 'error').length;
        },
    },
    watch: {
        show(open) {
            if (open) this.prepare();
        },
    },
    methods: {
        async prepare() {
            this.rows = [];
            this.preparing = true;
            this.prepareError = null;
            this.downloading = false;
            this.completed = false;
            this.cancelled = false;
            this.controllers = [];
            this.pickError = null;
            this.destName = '';
            this.basePrefix = state.view.prefix || '';
            try {
                const objects = await expandSelectionToObjects({
                    Bucket: state.view.bucket,
                    objects: state.download.objects,
                });
                this.rows = objects.map((o) => ({
                    fullkey: o.key,
                    localKey: relativeKey(o.key, this.basePrefix),
                    size: o.size,
                    sizeText: o.size != null ? bytesToSize(o.size) : '',
                    percent: 0,
                    status: '', // '', 'done', 'native', 'skipped', 'error', 'cancelled'
                    message: '',
                }));
            } catch (rawErr) {
                this.prepareError = normalizeAwsError(rawErr);
            } finally {
                this.preparing = false;
            }
        },
        // Label shown in the list before the download starts.
        pendingLabel(i) {
            const reason = this.skipReasons[i];
            return reason ? SKIP_MESSAGES[reason] : '';
        },
        async onDownload() {
            if (this.downloading || this.completed || !this.rows.length) return;
            const bucket = state.view.bucket;
            this.pickError = null;

            if (this.fsSupported) {
                let dirHandle;
                try {
                    dirHandle = await window.showDirectoryPicker({ id: 's3-download', mode: 'readwrite', startIn: 'downloads' });
                } catch (err) {
                    // User dismissed the folder picker -> do nothing.
                    if (err && err.name === 'AbortError') return;
                    // The browser blocks write access to sensitive folders
                    // (Downloads, Desktop, Documents, system dirs). Ask the
                    // user to pick a regular folder and let them retry.
                    this.pickError = 'That folder cannot be used. Browsers block system folders like '
                        + 'Downloads, Desktop and Documents. Please choose (or create) a regular folder and try again.';
                    return;
                }
                this.destName = dirHandle.name || '';
                this.downloading = true;
                this.cancelled = false;
                this.controllers = [];
                await this.runFsPhase(bucket, dirHandle);
            } else {
                this.downloading = true;
                this.cancelled = false;
                await this.runNativePhase(bucket);
            }

            this.downloading = false;
            this.completed = true;
        },
        async runFsPhase(bucket, dirHandle) {
            let idx = 0;
            const worker = async () => {
                while (idx < this.rows.length && !this.cancelled) {
                    const row = this.rows[idx++];
                    const controller = new AbortController();
                    this.controllers.push(controller);
                    try {
                        // This throws for a name we will not save (unsafe,
                        // hidden, or already there) before we download
                        // anything. markRowError turns it into the row label.
                        // The local path is the key relative to the folder
                        // being browsed; the fetch below uses the full key.
                        const writable = await openWritableForKey(dirHandle, row.localKey, {
                            replaceExisting: this.replaceExisting,
                            includeHidden: this.includeHidden,
                        });
                        await streamObjectToWritable({
                            Bucket: bucket,
                            Key: row.fullkey,
                            size: row.size,
                            writable,
                            signal: controller.signal,
                            onProgress: (loaded, total) => {
                                row.percent = total ? Math.round((loaded * 100) / total) : 0;
                            },
                        });
                        row.percent = 100;
                        row.status = 'done';
                    } catch (rawErr) {
                        this.markRowError(row, rawErr);
                    }
                }
            };
            const n = Math.min(CONCURRENCY, this.rows.length);
            await Promise.all(Array.from({ length: n }, () => worker()));
        },
        async runNativePhase(bucket) {
            // Native downloads are anchor-triggered and cannot be tracked or
            // aborted from JS; the are ran one at the time, spaced out, so the
            // browser doesn't fail rapid successive downloads.
            for (const row of this.rows) {
                if (this.cancelled) break;
                try {
                    await nativeDownloadObject(bucket, row.fullkey, { localKey: row.localKey });
                    row.percent = 100;
                    row.status = 'native';
                    row.message = 'Sent to browser';
                } catch (rawErr) {
                    this.markRowError(row, rawErr);
                }
                await new Promise((r) => { setTimeout(r, NATIVE_GAP_MS); });
            }
        },
        markRowError(row, rawErr) {
            const err = normalizeAwsError(rawErr);
            const code = err.code || err.name;
            if (code === 'AbortError' || this.cancelled) {
                row.status = 'cancelled';
                row.message = 'Cancelled';
            } else if (code === 'Hidden' || code === 'Exists') {
                // Deliberate refusals, not failures: the file is left alone.
                row.status = 'skipped';
                row.message = SKIP_MESSAGES[code];
            } else if (code === 'UnsafeKey' || code === 'UnrequestableKey') {
                row.status = 'error';
                row.message = SKIP_MESSAGES[code];
            } else if (code === 'TypeMismatchError') {
                // The name is taken locally by the wrong kind of thing: a
                // folder sits where this file should go, or a file sits where
                // one of its parent folders should. Renaming either side is
                // the user's call. We just report on it and don't look back.
                row.status = 'error';
                row.message = 'Name clashes with a local folder/file - skipped';
            } else if (code === 'ExpiredPresign') {
                // Must precede the 403 branch: an expired link is also a 403,
                // not only Access Denied
                row.status = 'error';
                row.message = 'Download link expired - retry (check the system clock)';
            } else if (code === 'AccessDenied' || err.statusCode === 403) {
                row.status = 'error';
                row.message = 'Access Denied';
            } else {
                row.status = 'error';
                row.message = `Failed: ${code || err.message}`;
            }
        },
        onCancel() {
            if (this.downloading) {
                this.cancelled = true;
                this.controllers.forEach((c) => { try { c.abort(); } catch { /* ignore */ } });
                this.controllers = [];
            } else {
                this.$emit('close');
            }
        },
        rowClass(row) {
            if (row.status === 'done' || row.status === 'native') return 'bg-success';
            if (row.status === 'error') return 'bg-danger';
            if (row.status === 'cancelled' || row.status === 'skipped') return 'bg-warning';
            return '';
        },
    },
    template: `
    <div class="modal fade show" tabindex="-1" style="display:block;" v-if="show">
      <div class="modal-dialog modal-lg modal-dialog-centered modal-dialog-scrollable">
        <div class="modal-content">
          <div class="modal-header">
            <h5 class="modal-title"><i class="fa fa-download be-title-icon" aria-hidden="true"></i>Download from <span class="be-mono be-title-path">{{ title }}</span></h5>
            <button type="button" class="btn-close" aria-label="Close" @click="$emit('close')" :disabled="downloading"></button>
          </div>
          <div class="modal-body">
            <p v-if="preparing" class="be-muted"><i class="fa fa-circle-notch fa-spin" aria-hidden="true"></i>&nbsp;Preparing download list...</p>
            <div v-if="prepareError" class="alert alert-danger">
              Error: {{ prepareError.message || prepareError.code || prepareError }}
            </div>
            <template v-if="!preparing && !prepareError">
              <p>
                The following {{ rows.length }} object(s) will be downloaded<template v-if="basePrefix">
                from <span class="be-mono">{{ basePrefix }}</span></template>.
              </p>
              <template v-if="fsSupported">
                <p class="text-muted">
                  You'll be asked to choose a destination folder. Files are saved there under the paths shown below,
                  <template v-if="basePrefix">relative to <span class="be-mono">{{ basePrefix }}</span>, </template>so
                  the folder structure below the current folder is kept.
                  Browsers block system folders (Downloads, Desktop, Documents), so pick or create a regular folder.
                  Files that already exist in it, and hidden files or folders (names starting with a dot), are
                  skipped unless you choose otherwise below.
                </p>
                <div class="form-check">
                  <input class="form-check-input" type="checkbox" id="dl-replace-existing"
                         v-model="replaceExisting" :disabled="downloading || completed"/>
                  <label class="form-check-label" for="dl-replace-existing">
                    Replace files that already exist in the destination folder
                  </label>
                </div>
                <div class="form-check" style="margin-bottom:8px;">
                  <input class="form-check-input" type="checkbox" id="dl-include-hidden"
                         v-model="includeHidden" :disabled="downloading || completed"/>
                  <label class="form-check-label" for="dl-include-hidden">
                    Include hidden files and folders (names starting with a dot)
                  </label>
                </div>
                <p v-if="destName" class="text-muted">Saving into: <strong>{{ destName }}</strong></p>
                <div v-if="flaggedCount && !downloading && !completed" class="alert alert-warning" role="alert">
                  {{ flaggedCount }} of {{ rows.length }} object(s) will be skipped (see the Progress column).
                </div>
              </template>
              <p v-else class="text-muted">
                Your browser will download each file individually (progress is shown in the browser's downloads).
                Folders cannot be created this way, so a path like <span class="be-mono">a/b.txt</span> is saved as
                <span class="be-mono">a_b.txt</span>.
              </p>
              <div v-if="pickError" class="alert alert-warning">{{ pickError }}</div>
              <div v-if="completed" class="alert" :class="failedCount ? 'alert-danger' : 'alert-secondary'" role="alert">
                {{ savedCount }} saved<span v-if="skippedCount">, {{ skippedCount }} skipped</span><span
                  v-if="failedCount">, {{ failedCount }} failed</span>.
              </div>
              <table class="table table-hover align-middle be-table be-table-compact">
                <thead>
                  <tr>
                    <th class="col-fixed">#</th><th class="col-key">Object</th>
                    <th class="col-fixed">Size</th><th style="width:220px;">Progress</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(row, i) in rows" :key="i">
                    <td class="col-fixed">{{ i + 1 }}</td>
                    <td class="col-key" :title="row.fullkey !== row.localKey ? row.fullkey : null">{{ row.localKey }}</td>
                    <td class="col-fixed">{{ row.sizeText }}</td>
                    <td style="min-width:220px;">
                      <div class="progress" style="margin-bottom:0;">
                        <span class="progress-bar" :class="rowClass(row)" :style="{ width: row.percent + '%' }">
                          {{ row.message || (row.percent + '%') }}
                        </span>
                      </div>
                      <small v-if="!row.status && pendingLabel(i)" class="text-warning">{{ pendingLabel(i) }}</small>
                    </td>
                  </tr>
                  <tr v-if="!rows.length">
                    <td colspan="4" class="text-center text-muted">Nothing to download</td>
                  </tr>
                </tbody>
              </table>
            </template>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-secondary" @click="onCancel">
              {{ downloading ? 'Cancel' : 'Close' }}
            </button>
            <button type="button" class="btn btn-primary" @click="onDownload"
                    :disabled="preparing || downloading || completed || !rows.length">
              <i class="fa fa-download" aria-hidden="true"></i>&nbsp;
              <span v-if="completed">Downloaded</span>
              <span v-else-if="!downloading && fsSupported && flaggedCount">Download ({{ writableCount }} of {{ rows.length }})</span>
              <span v-else-if="!downloading">Download ({{ rows.length }})</span>
              <span v-else>Downloading...</span>
            </button>
          </div>
        </div>
      </div>
    </div>
    `,
};
