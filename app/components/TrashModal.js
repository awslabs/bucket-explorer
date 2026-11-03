// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Trash modal: confirm and delete the selected objects/folders. Folders are
// expanded and deleted page-by-page (see deleteObjects in s3-service.js).
// Replaces the AngularJS TrashController.
//
// On open we run previewDelete() to count what would really be deleted,
// show that number of objects (not the row count) as the headline,
// and above a threshold require the count to be typed back before the
// button becomes active. (similar how AWS console allows for resource deletion)
import { state, refresh } from '../store.js';
import {
    deleteObjects, previewDelete, dedupeDeleteSelection, getBucketVersioning, isfolder,
    prefix2folder, fullpath2filename, prefix2parentfolder, fullpath2pathname, bytesToSize,
    mapStorage, normalizeAwsError,
} from '../s3-service.js';

// Above this many real objects, confirming needs the count typed back.
const TYPED_CONFIRM_THRESHOLD = 100;

// What to type when the true count is unknown or only a lower bound: a digit
// string would be misleading there.
const CONFIRM_WORD = 'DELETE';

export default {
    props: { show: { type: Boolean, default: false } },
    emits: ['close', 'done'],
    data() {
        return {
            deleting: false,
            progress: 0,
            error: null,
            // Preflight
            counting: false,
            preview: null,
            previewError: null,
            counted: { count: 0, bytes: 0, capped: false },
            typed: '',
            controller: null,
            previewToken: 0,
            // Recoverability + cancellation
            versioning: null, // { status, mfaDelete } once looked up
            deleteController: null,
            stopped: false,
        };
    },
    computed: {
        items() {
            // Map selected keys back to their object rows for display.
            const byKey = new Map(state.view.objects.map((o) => [o.key, o]));
            return state.view.selected
                .map((k) => byKey.get(k))
                .filter(Boolean)
                .map((o) => ({
                    key: o.key,
                    object: isfolder(o.key) ? prefix2folder(o.key) : fullpath2filename(o.key),
                    folder: isfolder(o.key) ? prefix2parentfolder(o.key) : fullpath2pathname(o.key),
                    class: o.storageClass ? (mapStorage[o.storageClass] || o.storageClass) : '',
                    size: o.size != null ? bytesToSize(o.size) : '',
                    rawSize: o.size,
                    isFolder: o.isFolder,
                }));
        },

        // The rows actually handed to the delete
        selection() {
            return dedupeDeleteSelection(
                this.items.map((i) => ({ key: i.key, isFolder: i.isFolder, size: i.rawSize })),
                state.settings.delimiter,
            );
        },

        // Display rows joined to their per-prefix preflight result.
        rows() {
            const byKey = new Map();
            if (this.preview) {
                for (const r of this.preview.rows) byKey.set(r.key, r);
            }
            return this.items.map((i) => {
                const p = byKey.get(i.key) || null;
                let objects = '';
                if (p && p.expanded) {
                    if (!p.counted) objects = 'not counted';
                    else objects = `${p.count.toLocaleString()}${this.preview.capped ? '+' : ''}`;
                } else if (p) {
                    objects = '1';
                }
                return {
                    ...i,
                    objects,
                    // Cumulative size of the objects under expanded prefix
                    realSize: (p && p.expanded && p.counted) ? bytesToSize(p.bytes) : i.size,
                };
            });
        },

        expandsFolders() {
            return this.selection.some((o) => isfolder(o.key) && state.settings.delimiter);
        },

        // Null while counting or when counting failed
        objectCount() {
            return this.preview ? this.preview.count : null;
        },

        countLabel() {
            if (this.preview) {
                return `${this.preview.count.toLocaleString()}${this.preview.capped ? '+' : ''}`;
            }
            return this.counting ? `${this.counted.count.toLocaleString()}...` : 'unknown';
        },

        totalSize() {
            if (!this.preview) return '';
            return `${bytesToSize(this.preview.bytes)}${this.preview.capped ? '+' : ''}`;
        },

        // Fail closed: an unknown or capped count always needs typed confirmation.
        needsTyped() {
            if (!this.preview) return true;
            if (this.preview.capped) return true;
            return this.preview.count >= TYPED_CONFIRM_THRESHOLD;
        },

        expected() {
            if (!this.preview || this.preview.capped) return CONFIRM_WORD;
            return String(this.preview.count);
        },

        confirmed() {
            return !this.needsTyped || this.typed.trim() === this.expected;
        },

        canDelete() {
            return !this.deleting && !this.counting && this.items.length > 0 && this.confirmed;
        },

        // Fail closed on recoverability: only an explicit 'Enabled' means a
        // delete can be undone. 'Suspended' and 'Unknown' both get the warning.
        recoverable() {
            return !!this.versioning && this.versioning.status === 'Enabled';
        },

        versioningNote() {
            if (!this.versioning) return '';
            if (this.versioning.status === 'Enabled') {
                return this.versioning.mfaDelete
                    ? 'Bucket versioning is enabled (with MFA Delete): deleted objects become previous versions.'
                    : 'Bucket versioning is enabled: deleted objects become previous versions and can be restored.';
            }
            if (this.versioning.status === 'Suspended') {
                return 'Versioning is SUSPENDED on this bucket: objects deleted now cannot be recovered.';
            }
            if (this.versioning.status === 'Unknown') {
                return 'Could not check whether this bucket is versioned, so assume this cannot be undone.';
            }
            return 'This bucket is NOT versioned: deleted objects cannot be recovered.';
        },
    },
    watch: {
        show(open) {
            if (open) this.runPreview();
            else this.reset();
        },
    },
    beforeUnmount() {
        this.abortPreview();
    },
    methods: {
        abortPreview() {
            if (this.controller) {
                this.controller.abort();
                this.controller = null;
            }
        },

        reset() {
            this.abortPreview();
            this.counting = false;
            this.preview = null;
            this.previewError = null;
            this.counted = { count: 0, bytes: 0, capped: false };
            this.typed = '';
            this.error = null;
            this.progress = 0;
            this.versioning = null;
            this.stopped = false;
        },

        // Abort an in-flight delete. Already-deleted objects stay deleted; this
        // only stops the recursion from continuing.
        stopDelete() {
            if (this.deleteController) this.deleteController.abort();
        },

        // Count what the delete would really remove, before the button becomes active.
        async runPreview() {
            this.reset();
            if (!this.items.length) return;
            this.previewToken += 1;
            const token = this.previewToken;
            this.controller = new AbortController();
            this.counting = true;
            try {
                const versioning = await getBucketVersioning(state.view.bucket);
                if (token !== this.previewToken) return;
                this.versioning = versioning;

                const preview = await previewDelete({
                    Bucket: state.view.bucket,
                    objects: this.selection,
                    delimiter: state.settings.delimiter,
                    signal: this.controller.signal,
                    onProgress: (p) => {
                        if (token === this.previewToken) this.counted = p;
                    },
                });
                if (token !== this.previewToken) return; // superseded by a reopen
                this.preview = preview;
            } catch (err) {
                if (err && err.name === 'AbortError') return;
                if (token !== this.previewToken) return;
                // Cannot size the blast radius (e.g. ListBucket denied):
                // inform and demand the word input
                this.previewError = normalizeAwsError(err).message || String(err);
            } finally {
                if (token === this.previewToken) this.counting = false;
            }
        },

        async onDelete() {
            if (!this.canDelete) return;
            this.deleting = true;
            this.error = null;
            this.stopped = false;
            this.progress = 0;
            this.deleteController = new AbortController();
            try {
                await deleteObjects({
                    Bucket: state.view.bucket,
                    objects: this.selection,
                    delimiter: state.settings.delimiter,
                    signal: this.deleteController.signal,
                    onProgress: (total) => { this.progress = total; },
                });
                this.$emit('close');
                await refresh();
            } catch (err) {
                if (err && err.name === 'AbortError') {
                    // Stay open and write what was deleted already.
                    this.stopped = true;
                    this.error = `Stopped after ${this.progress.toLocaleString()} object(s) were deleted.`
                        + (this.recoverable
                            ? ' They exist as previous versions.'
                            : ' Those cannot be recovered.');
                } else {
                    this.error = (normalizeAwsError(err).message) || String(err);
                }
                await refresh(); // the table must reflect what was removed
            } finally {
                this.deleting = false;
                this.deleteController = null;
            }
        },
    },
    template: `
    <div class="modal fade show" tabindex="-1" style="display:block;" v-if="show">
      <div class="modal-dialog modal-lg modal-dialog-centered modal-dialog-scrollable">
        <div class="modal-content">
          <div class="modal-header be-header-danger">
            <h5 class="modal-title">
              <i class="fa fa-trash-alt be-title-icon" aria-hidden="true"></i>Delete
              <span v-if="counting">objects (counting...)</span>
              <span v-else>{{ countLabel }} object(s)</span>
            </h5>
            <button type="button" class="btn-close" aria-label="Close"
                    :disabled="deleting" @click="$emit('close')"></button>
          </div>
          <div class="modal-body">
            <div v-if="error" class="alert alert-danger be-alert" role="alert">
              <i class="fa fa-exclamation-circle" aria-hidden="true"></i>&nbsp;{{ error }}
            </div>

            <div v-if="counting" class="alert alert-secondary" role="status">
              <i class="fa fa-spinner fa-spin"></i>&nbsp;
              Counting the objects under the selected folder(s)...
              {{ counted.count.toLocaleString() }} so far.
            </div>

            <div v-else-if="previewError" class="alert alert-warning" role="alert">
              <strong>Could not determine how many objects this would delete.</strong>
              {{ previewError }}<br>
              The selection may be far larger than the rows listed below.
            </div>

            <div v-else-if="preview" class="alert"
                 :class="expandsFolders ? 'alert-danger' : 'alert-secondary'" role="alert">
              <strong>{{ items.length }} selected row(s) &rarr; {{ countLabel }} object(s)<span
                v-if="totalSize">, {{ totalSize }}</span></strong>
              <div v-if="expandsFolders">
                Folders are deleted <strong>recursively</strong>: every object under the
                selected prefix goes, not just the rows shown.
              </div>
              <div v-if="preview.capped">
                Counting stopped at {{ preview.count.toLocaleString() }} -- the real total is higher.
              </div>
            </div>

            <!-- Recoverability is independent of the count, so it is shown as
                 soon as it is known: while counting, after a failed preflight,
                 and alongside the summary. -->
            <div v-if="versioningNote" class="alert py-2"
                 :class="recoverable ? 'alert-success' : 'alert-warning'" role="alert">
              <i class="fa" :class="recoverable ? 'fa-history' : 'fa-exclamation-triangle'"></i>&nbsp;
              <strong v-if="!recoverable">{{ versioningNote }}</strong>
              <span v-else>{{ versioningNote }}</span>
            </div>

            <p class="be-muted">These rows will be deleted from S3.</p>
            <table class="table table-hover align-middle be-table be-table-compact">
              <thead>
                <tr>
                  <th class="col-fixed">#</th><th class="col-key">Object</th><th class="col-fixed">Folder</th>
                  <th class="col-fixed">Class</th><th class="col-fixed">Objects</th><th class="col-fixed">Size</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(o, i) in rows" :key="o.key">
                  <td class="col-fixed">{{ i + 1 }}</td>
                  <td class="col-key">{{ o.object }}</td>
                  <td class="col-fixed">{{ o.folder }}</td>
                  <td class="col-fixed">{{ o.class }}</td>
                  <td class="col-fixed">{{ o.objects }}</td>
                  <td class="col-fixed">{{ o.realSize }}</td>
                </tr>
              </tbody>
            </table>

            <div v-if="needsTyped && !counting" class="mb-2">
              <label class="form-label" for="trash-confirm">
                Type <code>{{ expected }}</code> to confirm this delete.
              </label>
              <input id="trash-confirm" type="text" class="form-control" v-model="typed"
                     autocomplete="off" :disabled="deleting" :placeholder="expected">
            </div>

            <p v-if="deleting" class="text-muted">Deleted {{ progress }} so far...</p>
          </div>
          <div class="modal-footer">
            <button v-if="!deleting" type="button" class="btn btn-secondary"
                    @click="$emit('close')">Cancel</button>
            <button v-else type="button" class="btn btn-warning" @click="stopDelete">
              <i class="fa fa-stop"></i>&nbsp;Stop deleting
            </button>
            <button type="button" class="btn btn-danger" @click="onDelete" :disabled="!canDelete">
              <i class="fa fa-trash-alt" aria-hidden="true"></i>&nbsp;
              <span v-if="deleting">Deleting...</span>
              <span v-else-if="counting">Counting...</span>
              <span v-else>Delete {{ countLabel }} object(s)</span>
            </button>
          </div>
        </div>
      </div>
    </div>
    `,
};
