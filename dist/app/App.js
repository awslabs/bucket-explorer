// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Root component: top bar (brand, bucket chip, toolbar, theme toggle), the
// explorer surface or the welcome panel, the drag-drop upload overlay, and
// all modals. Replaces the AngularJS page shell + the ViewController toolbar.

import { state, signOut, refresh } from './store.js';
import { getFilesFromDataTransfer } from './file-utils.js';
import { currentTheme, toggleTheme } from './theme.js';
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
            // Mirrors the data-bs-theme attribute (set by theme.js) so the
            // toggle button can render the right icon reactively.
            theme: currentTheme(),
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
        isDark() { return this.theme === 'dark'; },
        themeToggleTitle() {
            return this.isDark ? 'Switch to light mode' : 'Switch to dark mode';
        },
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
            if (ms <= 15 * 60 * 1000) return 'be-pill-danger'; // < 15 min: red
            if (ms <= 30 * 60 * 1000) return 'be-pill-warn'; // < 30 min: amber
            return 'be-pill-ok';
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
        switchTheme() { this.theme = toggleTheme(); },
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
    <div id="page-wrapper" class="be-app">

      <header class="be-topbar">
        <div class="be-brand">
          <span class="be-brand-mark" aria-hidden="true"><i class="fa fa-cubes"></i></span>
          <span class="be-brand-name">Bucket Explorer</span>
          <span v-if="view.active" class="be-bucket-chip" :title="'Bucket: ' + view.bucket">
            <i class="fa fa-database" aria-hidden="true"></i><span class="be-bucket-name">{{ view.bucket }}</span>
          </span>
        </div>

        <div class="be-topbar-actions">
          <div class="be-toolbar" v-if="view.active">
            <span v-if="sessionTimerLabel" class="be-pill be-session" :class="sessionTimerClass"
                  title="Time until your session credentials expire">
              <i class="fa fa-clock" aria-hidden="true"></i>{{ sessionTimerLabel }}
            </span>
            <button type="button" class="be-icon-btn" title="New folder" @click="open('addfolder')">
              <i class="fa fa-folder-plus" aria-hidden="true"></i><span class="visually-hidden">New folder</span>
            </button>
            <button type="button" class="be-icon-btn" title="Upload files" @click="openUploadPicker()">
              <i class="fa fa-cloud-upload-alt" aria-hidden="true"></i><span class="visually-hidden">Upload files</span>
            </button>
            <button type="button" class="be-icon-btn" title="Upload folder" @click="openFolderPicker()">
              <i class="fa fa-folder-open" aria-hidden="true"></i><span class="visually-hidden">Upload folder</span>
            </button>
            <span class="be-toolbar-sep" aria-hidden="true"></span>
            <button type="button" class="be-icon-btn" title="Download selected" v-if="selectedCount" @click="openDownload()">
              <i class="fa fa-download" aria-hidden="true"></i><span class="be-icon-count">{{ selectedCount }}</span>
              <span class="visually-hidden">Download selected</span>
            </button>
            <button type="button" class="be-icon-btn be-icon-btn-danger" title="Delete selected" v-if="selectedCount" @click="open('trash')">
              <i class="fa fa-trash-alt" aria-hidden="true"></i><span class="be-icon-count">{{ selectedCount }}</span>
              <span class="visually-hidden">Delete selected</span>
            </button>
            <span class="be-toolbar-sep" aria-hidden="true" v-if="selectedCount"></span>
            <button type="button" class="be-icon-btn" title="Info" @click="open('info')">
              <i class="fa fa-info-circle" aria-hidden="true"></i><span class="visually-hidden">Info</span>
            </button>
            <button type="button" class="be-icon-btn" title="Refresh" @click="refreshNow()" :disabled="view.loading">
              <i class="fa fa-sync" :class="{ 'fa-spin': view.loading }" aria-hidden="true"></i><span class="visually-hidden">Refresh</span>
            </button>
            <button type="button" class="be-icon-btn" title="Settings" @click="open('settings')">
              <i class="fa fa-cog" aria-hidden="true"></i><span class="visually-hidden">Settings</span>
            </button>
            <button type="button" class="be-icon-btn" title="Sign out" @click="doSignOut()">
              <i class="fa fa-sign-out-alt" aria-hidden="true"></i><span class="visually-hidden">Sign out</span>
            </button>
            <span class="be-toolbar-sep" aria-hidden="true"></span>
          </div>

          <button type="button" class="be-icon-btn be-theme-toggle" :title="themeToggleTitle"
                  :aria-pressed="isDark ? 'true' : 'false'" @click="switchTheme()">
            <i class="fa" :class="isDark ? 'fa-sun' : 'fa-moon'" aria-hidden="true"></i>
            <span class="visually-hidden">{{ themeToggleTitle }}</span>
          </button>
        </div>
      </header>

      <main class="be-main"
            :class="{ dragover: dragover && view.active }"
            @dragover.prevent="dragover = true"
            @dragleave.prevent="dragover = false"
            @drop.prevent="onDrop">

        <section v-if="view.active" class="be-surface">
          <object-table></object-table>
        </section>

        <section v-else class="be-welcome">
          <div class="be-welcome-icon" aria-hidden="true"><i class="fa fa-cubes"></i></div>
          <h1 class="be-welcome-title">Welcome to Bucket Explorer</h1>
          <p class="be-welcome-text">Choose a region, a bucket and how to sign in, and the bucket's contents appear here.</p>
          <button type="button" class="btn btn-primary" @click="open('settings')">
            <i class="fa fa-cog" aria-hidden="true"></i>&nbsp;Open Settings
          </button>
        </section>

        <div class="be-drop-overlay" v-if="dragover && view.active" aria-hidden="true">
          <div class="be-drop-card">
            <i class="fa fa-cloud-upload-alt"></i>
            <div>Drop to upload into <strong>{{ view.bucket }}</strong></div>
          </div>
        </div>
      </main>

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
