// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Upload modal: review the staged files (from drag/drop or the file picker),
// upload them with per-file progress, allow cancel. Replaces the AngularJS
// UploadController. Files are read from state.upload.files.

import { state, refresh } from '../store.js';
import { uploadFile, bytesToSize, normalizeAwsError } from '../s3-service.js';

export default {
    props: { show: { type: Boolean, default: false } },
    emits: ['close'],
    data() {
        return {
            rows: [], uploading: false, completed: false, activeUploads: [],
        };
    },
    computed: {
        prefix() { return state.view.prefix || ''; },
        title() { return `${state.view.bucket}/${this.prefix}`; },
        // Remaining ms on the active session (null when it has no expiry).
        sessionRemainingMs() {
            if (!state.sessionExpiresAt) return null;
            const exp = Date.parse(state.sessionExpiresAt);
            return Number.isNaN(exp) ? null : exp - state.clock;
        },
        // Warn before uploading when the session will expire soon (< 30 min): a
        // long upload that crosses expiry fails partway with ExpiredToken and
        // can leave orphaned multipart parts.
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
            }));
            this.uploading = false;
            this.activeUploads = [];
            this.completed = false;
        },
        async onUpload() {
            if (this.uploading || this.completed || !this.rows.length) return;
            this.uploading = true;
            this.activeUploads = [];

            const bucket = state.view.bucket;
            const prefix = this.prefix;

            await Promise.all(this.rows.map(async (row) => {
                const key = (prefix || '') + (row.file.fullPath ? row.file.fullPath : row.file.name);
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
                  <th class="col-fixed">#</th><th class="col-key">Filename</th><th class="col-fixed">Type</th>
                  <th class="col-fixed">Size</th><th style="width:220px;">Progress</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, i) in rows" :key="i">
                  <td class="col-fixed">{{ i + 1 }}</td>
                  <td class="col-key">{{ row.name }}</td>
                  <td class="col-fixed">{{ row.type }}</td>
                  <td class="col-fixed">{{ row.size }}</td>
                  <td style="min-width:220px;">
                    <div class="progress" style="margin-bottom:0;">
                      <span class="progress-bar" :class="rowClass(row)" :style="{ width: row.percent + '%' }">
                        {{ row.message || (row.percent + '%') }}
                      </span>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="modal-footer">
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
