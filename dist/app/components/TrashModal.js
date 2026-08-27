// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Trash modal: confirm and delete the selected objects/folders. Folders are
// expanded and deleted page-by-page (see deleteObjects in s3-service.js).
// Replaces the AngularJS TrashController.

import { state, refresh } from '../store.js';
import {
    deleteObjects, isfolder, prefix2folder, fullpath2filename,
    prefix2parentfolder, fullpath2pathname, bytesToSize, mapStorage, normalizeAwsError,
} from '../s3-service.js';

export default {
    props: { show: { type: Boolean, default: false } },
    emits: ['close', 'done'],
    data() {
        return { deleting: false, progress: 0, error: null };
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
                    isFolder: o.isFolder,
                }));
        },
    },
    methods: {
        async onDelete() {
            if (this.deleting || !this.items.length) return;
            this.deleting = true;
            this.error = null;
            this.progress = 0;
            try {
                await deleteObjects({
                    Bucket: state.view.bucket,
                    objects: this.items.map((i) => ({ key: i.key, isFolder: i.isFolder })),
                    delimiter: state.settings.delimiter,
                    onProgress: (total) => { this.progress = total; },
                });
                this.$emit('close');
                await refresh();
            } catch (err) {
                this.error = (normalizeAwsError(err).message) || String(err);
            } finally {
                this.deleting = false;
            }
        },
    },
    template: `
    <div class="modal fade show" tabindex="-1" style="display:block;" v-if="show">
      <div class="modal-dialog modal-lg">
        <div class="modal-content">
          <div class="modal-header">
            <h4 class="modal-title">Bucket Explorer: Delete {{ items.length }} object(s)</h4>
            <button type="button" class="btn-close btn-close-white" aria-label="Close" @click="$emit('close')"></button>
          </div>
          <div class="modal-body">
            <p>Please confirm that you want to delete the following from S3.
               Folders are deleted recursively.</p>
            <p v-if="error" class="text-danger">{{ error }}</p>
            <table class="table table-bordered table-hover table-striped">
              <thead>
                <tr><th>#</th><th>Object</th><th>Folder</th><th>Class</th><th>Size</th></tr>
              </thead>
              <tbody>
                <tr v-for="(o, i) in items" :key="o.key">
                  <td>{{ i + 1 }}</td>
                  <td>{{ o.object }}</td>
                  <td>{{ o.folder }}</td>
                  <td>{{ o.class }}</td>
                  <td>{{ o.size }}</td>
                </tr>
              </tbody>
            </table>
            <p v-if="deleting" class="text-muted">Deleted {{ progress }} so far...</p>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-secondary" @click="$emit('close')" :disabled="deleting">Cancel</button>
            <button type="button" class="btn btn-danger" @click="onDelete" :disabled="deleting || !items.length">
              <i class="fa fa-trash-alt fa-lg"></i>&nbsp;
              <span v-if="!deleting">Delete ({{ items.length }})</span><span v-else>Deleting...</span>
            </button>
          </div>
        </div>
      </div>
    </div>
    `,
};
