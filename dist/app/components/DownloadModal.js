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

import { state } from '../store.js';
import {
    expandSelectionToObjects, streamObjectToWritable, nativeDownloadObject,
    downloadSupportsFileSystem, bytesToSize, normalizeAwsError,
} from '../s3-service.js';

const CONCURRENCY = 3;
const NATIVE_GAP_MS = 700; // space native anchor-triggered downloads. If not provided, sometimes donloads are failing before they actually began

// Resolve (creating as needed) a writable stream for an object key inside the
// chosen directory, recreating the key's folder structure.
async function writableForKey(dirHandle, key) {
    const parts = key.split('/').filter(Boolean);
    const filename = parts.pop();
    let dir = dirHandle;
    for (const part of parts) {
        dir = await dir.getDirectoryHandle(part, { create: true });
    }
    const fileHandle = await dir.getFileHandle(filename, { create: true });
    return fileHandle.createWritable();
}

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
        };
    },
    computed: {
        title() { return state.view.bucket; },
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
            try {
                const objects = await expandSelectionToObjects({
                    Bucket: state.view.bucket,
                    objects: state.download.objects,
                });
                this.rows = objects.map((o) => ({
                    fullkey: o.key,
                    size: o.size,
                    sizeText: o.size != null ? bytesToSize(o.size) : '',
                    percent: 0,
                    status: '', // '', 'done', 'native', 'error', 'cancelled'
                    message: '',
                }));
            } catch (rawErr) {
                this.prepareError = normalizeAwsError(rawErr);
            } finally {
                this.preparing = false;
            }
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
                        const writable = await writableForKey(dirHandle, row.fullkey);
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
                    await nativeDownloadObject(bucket, row.fullkey);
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
            if (row.status === 'cancelled') return 'bg-warning';
            return '';
        },
    },
    template: `
    <div class="modal fade show" tabindex="-1" style="display:block;" v-if="show">
      <div class="modal-dialog modal-lg">
        <div class="modal-content">
          <div class="modal-header">
            <h4 class="modal-title">Download from:&nbsp;{{ title }}</h4>
            <button type="button" class="btn-close btn-close-white" aria-label="Close" @click="$emit('close')" :disabled="downloading"></button>
          </div>
          <div class="modal-body">
            <p v-if="preparing" class="text-muted">Preparing download list...</p>
            <div v-if="prepareError" class="alert alert-danger">
              Error: {{ prepareError.message || prepareError.code || prepareError }}
            </div>
            <template v-if="!preparing && !prepareError">
              <p>The following {{ rows.length }} object(s) will be downloaded.</p>
              <p v-if="fsSupported" class="text-muted">
                You'll be asked to choose a destination folder; files are saved there with their folder structure.
                Browsers block system folders (Downloads, Desktop, Documents), so pick or create a regular folder.
              </p>
              <p v-else class="text-muted">
                Your browser will download each file individually (progress is shown in the browser's downloads).
              </p>
              <div v-if="pickError" class="alert alert-warning">{{ pickError }}</div>
              <table class="table table-bordered table-hover table-striped">
                <thead>
                  <tr><th>#</th><th>Object</th><th>Size</th><th>Progress</th></tr>
                </thead>
                <tbody>
                  <tr v-for="(row, i) in rows" :key="i">
                    <td>{{ i + 1 }}</td>
                    <td>{{ row.fullkey }}</td>
                    <td>{{ row.sizeText }}</td>
                    <td style="min-width:160px;">
                      <div class="progress" style="margin-bottom:0;">
                        <span class="progress-bar" :class="rowClass(row)" :style="{ width: row.percent + '%' }">
                          {{ row.message || (row.percent + '%') }}
                        </span>
                      </div>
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
              <i class="fa fa-download fa-lg"></i>&nbsp;
              <span v-if="completed">Downloaded</span>
              <span v-else-if="!downloading">Download ({{ rows.length }})</span>
              <span v-else>Downloading...</span>
            </button>
          </div>
        </div>
      </div>
    </div>
    `,
};
