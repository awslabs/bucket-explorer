// Copyright 2025 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Root component: page panel, header controls, breadcrumb/table, and the
// Settings modal. Replaces the AngularJS page shell + ViewController toolbar.

import { state, signOut, refresh } from './store.js';
import SettingsModal from './components/SettingsModal.js';
import ObjectTable from './components/ObjectTable.js';

export default {
    components: { SettingsModal, ObjectTable },
    data() {
        return { state, settingsOpen: false };
    },
    computed: {
        view() { return state.view; },
        signedInOidc() { return state.oidc.signedIn; },
    },
    mounted() {
        // Open Settings on first load, like the original app.
        this.settingsOpen = true;
    },
    methods: {
        openSettings() { this.settingsOpen = true; },
        closeSettings() { this.settingsOpen = false; },
        refreshNow() { refresh(); },
        doSignOut() {
            signOut();
            this.settingsOpen = true;
        },
    },
    template: `
    <div id="page-wrapper">
      <div class="row">
        <div class="col-lg-12">
          <div class="panel panel-primary">
            <div class="panel-heading clearfix">
              <div class="btn-group pull-left">
                <div class="title pull-left">Amazon S3 Explorer (v3 alpha)&nbsp;</div>
              </div>
              <div class="pull-right" v-if="view.active">
                <div class="btn-group">
                  <span class="btn fa fa-sync fa-2x" title="Refresh" style="cursor:pointer;"
                        @click="refreshNow()"></span>
                  <span class="btn fa fa-sign-out-alt fa-2x" title="Sign out" style="cursor:pointer;"
                        v-if="signedInOidc" @click="doSignOut()"></span>
                  <span class="btn fa fa-cog fa-2x" title="Settings" style="cursor:pointer;"
                        @click="openSettings()"></span>
                </div>
              </div>
            </div>
            <div class="panel-body">
              <object-table v-if="view.active"></object-table>
              <p v-else class="text-muted">Use Settings to choose a bucket and credentials.</p>
            </div>
          </div>
        </div>
      </div>

      <settings-modal :show="settingsOpen" @close="closeSettings"></settings-modal>
      <div class="modal-backdrop fade in" v-if="settingsOpen"></div>
    </div>
    `,
};
