// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Root component: page panel, header controls, breadcrumb/table, drag-drop
// upload zone, and all modals. Replaces the AngularJS page shell + the
// ViewController toolbar.

import { state, signOut, refresh } from './store.js';
import { getFilesFromDataTransfer } from './file-utils.js';
import SettingsModal from './components/SettingsModal.js';
import ObjectTable from './components/ObjectTable.js';
import AddFolderModal from './components/AddFolderModal.js';
import InfoModal from './components/InfoModal.js';
import UploadModal from './components/UploadModal.js';
import TrashModal from './components/TrashModal.js';
import DownloadModal from './components/DownloadModal.js';

export default {
    components: {
        SettingsModal, ObjectTable, AddFolderModal, InfoModal, UploadModal, TrashModal, DownloadModal,
    },
    data() {
        return {
            state,
            modal: null, // 'settings' | 'addfolder' | 'info' | 'upload' | 'trash' | 'download' | null
            dragover: false,
        };
    },
    computed: {
        view() { return state.view; },
        // Note: there is deliberately no `hasPersistedSession` gate for the
        // sign-out button any more. Credentials sit in memory for the life of
        // the page whether or not a session is persisted, so there is always
        // something to clear while a bucket is open.
        anyModalOpen() { return this.modal !== null; },
        selectedCount() { return state.view.selected.length; },
        // Session countdown: ms until the active credentials expire (null when
        // the session has no expiry, e.g. raw IAM keys -> the badge is hidden).
        sessionRemainingMs() {
            if (!state.sessionExpiresAt) return null;
            const exp = Date.parse(state.sessionExpiresAt);
            return Number.isNaN(exp) ? null : exp - state.clock;
        },
        sessionTimerLabel() {
            const ms = this.sessionRemainingMs;
            if (ms === null) return '';
            if (ms <= 0) return 'Session expired';
            const s = Math.floor(ms / 1000);
            const h = Math.floor(s / 3600);
            const m = Math.floor((s % 3600) / 60);
            const sec = s % 60;
            const pad = (n) => String(n).padStart(2, '0');
            const t = h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
            return `Session ${t}`;
        },
        sessionTimerClass() {
            const ms = this.sessionRemainingMs;
            if (ms === null) return '';
            if (ms <= 15 * 60 * 1000) return 'bg-danger'; // < 15 min: red
            if (ms <= 30 * 60 * 1000) return 'bg-warning text-dark'; // < 30 min: amber
            return 'bg-light text-dark';
        },
    },
    mounted() {
        // Open Settings on first load, unless a persisted session was already
        // restored (in which case the bucket view will appear).
        if (!state.view.active) {
            this.modal = 'settings';
        }
    },
    methods: {
        open(name) { this.modal = name; },
        close() { this.modal = null; },
        refreshNow() { refresh(); },
        doSignOut() {
            signOut();
            this.modal = 'settings';
        },
        openUploadPicker() {
            this.$refs.fileInput.click();
        },
        openFolderPicker() {
            this.$refs.folderInput.click();
        },
        openDownload() {
            const selected = state.view.objects.filter((o) => state.view.selected.includes(o.key));
            state.download.objects = selected;
            this.open('download');
        },
        onFilePicked(e) {
            const files = Array.from(e.target.files || []);
            if (files.length) {
                state.upload.files = files;
                this.open('upload');
            }
            e.target.value = '';
        },
        onFolderPicked(e) {
            const files = Array.from(e.target.files || []);
            // Mirror the drag/drop path by storing it as fullPath
            // so the upload preserves folder structure.
            files.forEach((f) => {
                if (!f.fullPath && f.webkitRelativePath) f.fullPath = f.webkitRelativePath;
            });
            if (files.length) {
                state.upload.files = files;
                this.open('upload');
            }
            e.target.value = '';
        },
        async onDrop(e) {
            this.dragover = false;
            if (!state.view.active) return; // only when a bucket is open
            const files = await getFilesFromDataTransfer(e.dataTransfer);
            if (files.length) {
                state.upload.files = files;
                this.open('upload');
            }
        },
    },
    template: `
    <div id="page-wrapper">
      <div class="row">
        <div class="col-lg-12">
          <div class="card"
               :class="{ dragover: dragover }"
               @dragover.prevent="dragover = true"
               @dragleave.prevent="dragover = false"
               @drop.prevent="onDrop">

            <div class="card-header bg-primary text-white">
              <div class="float-start">
                <div class="title">Bucket Explorer</div>
              </div>
              <div class="float-end" v-if="view.active">
                <span v-if="sessionTimerLabel" class="badge align-middle" :class="sessionTimerClass"
                      style="margin-right:8px;" title="Time until your session credentials expire">
                  {{ sessionTimerLabel }}
                </span>
                <div class="btn-group">
                  <span class="btn fa fa-folder-plus fa-2x text-white" title="New folder" style="cursor:pointer;"
                        @click="open('addfolder')"></span>
                  <span class="btn fa fa-cloud-upload-alt fa-2x text-white" title="Upload files" style="cursor:pointer;"
                        @click="openUploadPicker()"></span>
                  <span class="btn fa fa-folder-open fa-2x text-white" title="Upload folder" style="cursor:pointer;"
                        @click="openFolderPicker()"></span>
                  <span class="btn fa fa-download fa-2x text-white" title="Download selected" style="cursor:pointer;"
                        v-if="selectedCount" @click="openDownload()"></span>
                  <span class="btn fa fa-trash-alt fa-2x text-white" title="Delete selected" style="cursor:pointer;"
                        v-if="selectedCount" @click="open('trash')"></span>
                  <span class="btn fa fa-info-circle fa-2x text-white" title="Info" style="cursor:pointer;"
                        @click="open('info')"></span>
                  <span class="btn fa fa-sync fa-2x text-white" title="Refresh" style="cursor:pointer;"
                        @click="refreshNow()"></span>
                  <span class="btn fa fa-sign-out-alt fa-2x text-white" title="Sign out" style="cursor:pointer;"
                        @click="doSignOut()"></span>
                  <span class="btn fa fa-cog fa-2x text-white" title="Settings" style="cursor:pointer;"
                        @click="open('settings')"></span>
                </div>
              </div>
            </div>

            <div class="card-body">
              <object-table v-if="view.active"></object-table>
              <p v-else class="text-muted">Use Settings to choose a bucket and credentials.</p>
            </div>
          </div>
        </div>
      </div>

      <input ref="fileInput" type="file" multiple style="display:none;" @change="onFilePicked"/>
      <input ref="folderInput" type="file" webkitdirectory multiple style="display:none;" @change="onFolderPicked"/>

      <settings-modal :show="modal==='settings'" @close="close"></settings-modal>
      <add-folder-modal :show="modal==='addfolder'" @close="close"></add-folder-modal>
      <info-modal :show="modal==='info'" @close="close"></info-modal>
      <upload-modal :show="modal==='upload'" @close="close"></upload-modal>
      <trash-modal :show="modal==='trash'" @close="close"></trash-modal>
      <download-modal :show="modal==='download'" @close="close"></download-modal>
      <div class="modal-backdrop fade show" v-if="anyModalOpen"></div>
    </div>
    `,
};
