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
      <div class="modal-dialog modal-dialog-centered">
        <div class="modal-content">
          <form @submit.prevent="onSubmit">
            <div class="modal-header">
              <h5 class="modal-title"><i class="fa fa-folder-plus be-title-icon" aria-hidden="true"></i>New folder</h5>
              <button type="button" class="btn-close" aria-label="Close" @click="$emit('close')"></button>
            </div>
            <div class="modal-body be-form">
              <label class="form-label" for="nf-name">Folder path</label>
              <div class="input-group">
                <span class="input-group-text be-mono" v-if="viewPrefix">{{ viewPrefix }}</span>
                <input id="nf-name" v-model="entered" type="text" class="form-control" placeholder="folder-01 or wallpaper/animals/dogs"
                       autocomplete="off" spellcheck="false"/>
              </div>
              <div class="form-text">Relative to the current location. Nested paths create every level at once.</div>
              <p v-if="entered" class="be-form-preview">
                <i class="fa fa-folder be-icon-folder" aria-hidden="true"></i>&nbsp;<span class="be-mono">{{ targetKey }}</span>
              </p>
              <div v-if="error" class="alert alert-danger be-alert" role="alert">
                <i class="fa fa-exclamation-circle" aria-hidden="true"></i>&nbsp;{{ error }}
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" @click="$emit('close')">Cancel</button>
              <button type="submit" class="btn btn-primary" :disabled="!entered || busy">
                <i class="fa fa-folder-plus" aria-hidden="true"></i>&nbsp;<span v-if="!busy">Add folder</span><span v-else>Adding...</span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
    `,
};
