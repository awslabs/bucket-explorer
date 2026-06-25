// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Add Folder modal. Creates a zero-byte object with a trailing slash to
// simulate a folder. Replaces the AngularJS AddFolderController.

import { state, refresh } from '../store.js';
import { createFolder, stripLeadTrailSlash, normalizeAwsError } from '../s3-service.js';

export default {
    props: { show: { type: Boolean, default: false } },
    emits: ['close'],
    data() {
        return { entered: '', busy: false, error: null };
    },
    computed: {
        viewPrefix() { return state.view.prefix || ''; },
        targetKey() {
            const ef = stripLeadTrailSlash(this.entered);
            return ef ? `${stripLeadTrailSlash(this.viewPrefix + ef)}/` : '';
        },
    },
    methods: {
        async onSubmit() {
            if (!this.entered || this.busy) return;
            this.busy = true;
            this.error = null;
            try {
                const result = await createFolder(state.view.bucket, this.targetKey);
                if (result === 'exists') {
                    this.error = `A folder or object already exists at ${this.targetKey}`;
                    return;
                }
                this.entered = '';
                this.$emit('close');
                await refresh();
            } catch (err) {
                this.error = (normalizeAwsError(err).message) || String(err);
            } finally {
                this.busy = false;
            }
        },
    },
    template: `
    <div class="modal fade show" tabindex="-1" style="display:block;" v-if="show">
      <div class="modal-dialog">
        <div class="modal-content">
          <form @submit.prevent="onSubmit">
            <div class="modal-header">
              <h4 class="modal-title">Bucket Explorer: New Folder</h4>
              <button type="button" class="btn-close btn-close-white" aria-label="Close" @click="$emit('close')"></button>
            </div>
            <div class="modal-body">
              <div class="card">
                <div class="card-body">
                  <p>Please enter the relative path of the S3 folder to add, for example folder-01 or wallpaper/animals/dogs</p>
                  <div class="input-group bottom-marg-10">
                    <span class="input-group-text">{{ viewPrefix }}</span>
                    <input v-model="entered" type="text" class="form-control" placeholder="folder"/>
                  </div>
                  <p v-if="entered">The new S3 folder will be {{ targetKey }}.</p>
                  <p v-if="error" class="text-danger">{{ error }}</p>
                </div>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" @click="$emit('close')">Cancel</button>
              <button type="submit" class="btn btn-primary" :disabled="!entered || busy">
                <i class="fa fa-folder-plus fa-lg"></i>&nbsp;<span v-if="!busy">Add Folder</span><span v-else>Adding...</span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
    `,
};
