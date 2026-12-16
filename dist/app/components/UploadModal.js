// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Upload dialog: review the staged files (state.upload.files), upload with
// per-file progress, allow cancel.

import { state, refresh } from '../store.js';
import {
    uploadFile, bytesToSize, normalizeAwsError, objectUrl, s3Uri,
} from '../s3-service.js';

export default {
    props: { show: { type: Boolean, default: false } },
    emits: ['close'],
    data() {
        return {
            rows: [], uploading: false, completed: false, activeUploads: [],
            allCopied: false, foldersCopied: false,
        };
    },
    computed: {
        prefix() { return state.view.prefix || ''; },
        title() { return `${state.view.bucket}/${this.prefix}`; },
        // navigator.clipboard is absent over plain http; the copy controls
        // render disabled there rather than silently failing.
        clipboardAvailable() {
            return typeof navigator !== 'undefined' && !!(navigator.clipboard && navigator.clipboard.writeText);
        },
        doneRows() { return this.rows.filter((r) => r.status === 'done'); },
        // Only done rows with a "/" in their relative path belong to a folder;
        // a flat file in a mixed batch never yields a folder URI.
        folderNames() {
            const seen = new Set();
            const out = [];
            for (const r of this.doneRows) {
                const fp = r.file && r.file.fullPath;
                if (typeof fp !== 'string' || !fp.includes('/')) continue;
                const top = fp.split('/')[0];
                if (top && !seen.has(top)) { seen.add(top); out.push(top); }
            }
            return out;
        },
        // Remaining ms on the active session (null when it has no expiry).
        sessionRemainingMs() {
            if (!state.sessionExpiresAt) return null;
            const exp = Date.parse(state.sessionExpiresAt);
            return Number.isNaN(exp) ? null : exp - state.clock;
        },
        // Under 30 min left: an upload that crosses expiry fails partway with
        // ExpiredToken and can leave orphaned multipart parts.
        sessionWarn() {
            const ms = this.sessionRemainingMs;
            return ms !== null && ms <= 30 * 60 * 1000;
        },
        sessionWarnText() {
            const ms = this.sessionRemainingMs;
            if (ms === null) return '';
            if (ms <= 0) return 'Your session has expired. Renew it (sign out and back in) before uploading.';
            const mins = Math.max(1, Math.round(ms / 60000));
            return `Your session expires in about ${mins} min. A large upload may not finish and can fail partway, consider renewing your session first.`;
        },
    },
    watch: {
        show(open) {
            if (open) this.buildRows();
        },
    },
    methods: {
        buildRows() {
            this.rows = state.upload.files.map((f) => ({
                file: f,
                name: f.fullPath || f.name,
                type: f.type,
                size: bytesToSize(f.size),
                percent: 0,
                status: '', // '', 'done', 'error', 'cancelled'
                message: '',
                key: '', // the exact uploaded key, set in onUpload
                copyState: '', // '', 'ok', 'err' (per-row copy feedback)
                copyMsg: '',
            }));
            this.uploading = false;
            this.activeUploads = [];
            this.completed = false;
            this.allCopied = false;
            this.foldersCopied = false;
        },
        async onUpload() {
            if (this.uploading || this.completed || !this.rows.length) return;
            this.uploading = true;
            this.activeUploads = [];

            const bucket = state.view.bucket;
            const prefix = this.prefix;

            await Promise.all(this.rows.map(async (row) => {
                const key = (prefix || '') + (row.file.fullPath ? row.file.fullPath : row.file.name);
                row.key = key;
                const handle = uploadFile({
                    Bucket: bucket,
                    Key: key,
                    Body: row.file,
                    ContentType: row.file.type,
                    onProgress: (loaded, total) => {
                        row.percent = total ? Math.round((loaded * 100) / total) : 0;
                    },
                });
                this.activeUploads.push(handle);
                try {
                    await handle.done;
                    row.percent = 100;
                    row.status = 'done';
                } catch (rawErr) {
                    const err = normalizeAwsError(rawErr);
                    const code = err.code || err.name;
                    if (code === 'AccessDenied') {
                        row.status = 'error';
                        row.message = 'Access Denied';
                    } else if (code === 'RequestAbortedError' || code === 'AbortError') {
                        row.status = 'cancelled';
                        row.message = 'Cancelled';
                    } else {
                        row.status = 'error';
                        row.message = `Failed: ${code}`;
                    }
                }
            }));

            this.uploading = false;
            this.completed = true;
            await refresh();
        },
        onCancel() {
            if (this.uploading && this.activeUploads.length) {
                this.activeUploads.forEach((u) => { try { u.abort(); } catch { /* ignore */ } });
                this.activeUploads = [];
            } else {
                this.$emit('close');
            }
        },
        rowClass(row) {
            if (row.status === 'done') return 'bg-success';
            if (row.status === 'error') return 'bg-danger';
            if (row.status === 'cancelled') return 'bg-warning';
            return '';
        },
        // A finished row fills the track, so its message is not cut to the progress made.
        barWidth(row) {
            return row.status ? 100 : row.percent;
        },
        rowCopyIcon(row) {
            if (row.copyState === 'ok') return 'fa-check text-success';
            if (row.copyState === 'err') return 'fa-exclamation-triangle text-warning';
            return 'fa-link';
        },
        rowCopyTitle(row) {
            if (!this.clipboardAvailable) return 'Copying needs HTTPS';
            if (row.copyState === 'err') return row.copyMsg || 'Copy failed';
            return 'Copy URL';
        },
        // The icon flips to a tick (or warning) for 1500 ms, then reverts.
        flashRow(row, nextState, message = '') {
            row.copyState = nextState;
            row.copyMsg = message;
            setTimeout(() => { row.copyState = ''; row.copyMsg = ''; }, 1500);
        },
        async copyRowUrl(row) {
            try {
                await navigator.clipboard.writeText(objectUrl(state.view.bucket, row.key));
                this.flashRow(row, 'ok');
            } catch (err) {
                this.flashRow(row, 'err', (err && err.message) || 'Copy failed');
            }
        },
        async copyAllUrls() {
            const text = this.doneRows.map((r) => objectUrl(state.view.bucket, r.key)).join('\n');
            try {
                await navigator.clipboard.writeText(text);
                this.allCopied = true;
                setTimeout(() => { this.allCopied = false; }, 1500);
            } catch { /* ignore */ }
        },
        async copyFolderUris() {
            const prefix = this.prefix;
            const text = this.folderNames.map((f) => s3Uri(state.view.bucket, `${prefix}${f}/`)).join('\n');
            try {
                await navigator.clipboard.writeText(text);
                this.foldersCopied = true;
                setTimeout(() => { this.foldersCopied = false; }, 1500);
            } catch { /* ignore */ }
        },
    },
    template: `
    <div class="modal fade show" tabindex="-1" style="display:block;" v-if="show">
      <div class="modal-dialog modal-lg modal-dialog-centered modal-dialog-scrollable">
        <div class="modal-content">
          <div class="modal-header">
            <h5 class="modal-title"><i class="fa fa-cloud-upload-alt be-title-icon" aria-hidden="true"></i>Upload to <span class="be-mono be-title-path">{{ title }}</span></h5>
            <button type="button" class="btn-close" aria-label="Close" @click="$emit('close')" :disabled="uploading"></button>
          </div>
          <div class="modal-body">
            <div v-if="sessionWarn" class="alert alert-warning be-alert" role="alert">
              <i class="fa fa-exclamation-triangle" aria-hidden="true"></i>&nbsp;{{ sessionWarnText }}
            </div>
            <p class="be-muted">These files will be uploaded to S3.</p>
            <table class="table table-hover align-middle be-table be-table-compact">
              <thead>
                <tr>
                  <th class="col-fixed"><span class="visually-hidden">Copy URL</span></th>
                  <th class="col-fixed">#</th><th class="col-key">Filename</th><th class="col-fixed">Type</th>
                  <th class="col-fixed">Size</th><th style="width:220px;">Progress</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, i) in rows" :key="i">
                  <td class="col-fixed">
                    <button v-if="row.status === 'done'" type="button" class="btn btn-link btn-sm p-0 be-copy-url"
                            @click.stop="copyRowUrl(row)" :disabled="!clipboardAvailable"
                            :title="rowCopyTitle(row)" :aria-label="'Copy URL of ' + row.name">
                      <i class="fa" :class="rowCopyIcon(row)" aria-hidden="true"></i>
                    </button>
                  </td>
                  <td class="col-fixed">{{ i + 1 }}</td>
                  <td class="col-key">{{ row.name }}</td>
                  <td class="col-fixed">{{ row.type }}</td>
                  <td class="col-fixed">{{ row.size }}</td>
                  <td style="min-width:220px;">
                    <div class="progress" style="margin-bottom:0;">
                      <span class="progress-bar" :class="rowClass(row)" :style="{ width: barWidth(row) + '%' }"
                            :title="row.message || null">
                        {{ row.message || (row.percent + '%') }}
                      </span>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="modal-footer">
            <div v-if="completed && doneRows.length" class="me-auto">
              <button type="button" class="btn btn-outline-secondary btn-sm be-copy-urls"
                      @click="copyAllUrls" :disabled="!clipboardAvailable"
                      :title="clipboardAvailable ? '' : 'Copying needs HTTPS'">
                <i class="fa fa-link" aria-hidden="true"></i>&nbsp;
                <span v-if="allCopied">Copied {{ doneRows.length }} URLs</span>
                <span v-else>Copy URLs ({{ doneRows.length }})</span>
              </button>
              <button v-if="folderNames.length" type="button" class="btn btn-outline-secondary btn-sm ms-2 be-copy-folder-uris"
                      @click="copyFolderUris" :disabled="!clipboardAvailable"
                      :title="clipboardAvailable ? '' : 'Copying needs HTTPS'">
                <i class="fa fa-link" aria-hidden="true"></i>&nbsp;
                <span v-if="foldersCopied">Copied {{ folderNames.length }} URIs</span>
                <span v-else>Copy folder URIs ({{ folderNames.length }})</span>
              </button>
            </div>
            <button type="button" class="btn btn-secondary" @click="onCancel">
              {{ uploading ? 'Cancel' : 'Close' }}
            </button>
            <button type="button" class="btn btn-primary" @click="onUpload" :disabled="uploading || completed || !rows.length">
              <i class="fa fa-cloud-upload-alt" aria-hidden="true"></i>&nbsp;
              <span v-if="completed">Uploaded</span>
              <span v-else-if="!uploading">Upload ({{ rows.length }})</span>
              <span v-else>Uploading...</span>
            </button>
          </div>
        </div>
      </div>
    </div>
    `,
};
