// Copyright 2025 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Settings modal: region, bucket, authentication mode, OIDC sign-in.
// Replaces the AngularJS SettingsController + the ng-show/ng-hide markup.
// Conditional credential fields use v-if (not v-show) so hidden required
// inputs never block submission -- the same fix we made in the Angular app.

import { state, applySettings, signInWithOidc } from '../store.js';

const REGIONS = [
    ['ap-south-1', 'Asia Pacific (Mumbai)'],
    ['ap-northeast-2', 'Asia Pacific (Seoul)'],
    ['ap-southeast-1', 'Asia Pacific (Singapore)'],
    ['ap-southeast-2', 'Asia Pacific (Sydney)'],
    ['ap-northeast-1', 'Asia Pacific (Tokyo)'],
    ['ca-central-1', 'Canada (Central)'],
    ['eu-central-1', 'EU (Frankfurt)'],
    ['eu-west-1', 'EU (Ireland)'],
    ['eu-west-2', 'EU (London)'],
    ['eu-west-3', 'EU (Paris)'],
    ['eu-north-1', 'EU (Stockholm)'],
    ['sa-east-1', 'South America (Sao Paulo)'],
    ['us-east-1', 'US East (N. Virginia)'],
    ['us-east-2', 'US East (Ohio)'],
    ['us-west-1', 'US West (N. California)'],
    ['us-west-2', 'US West (Oregon)'],
];

export default {
    props: {
        show: { type: Boolean, default: false },
    },
    emits: ['close'],
    data() {
        return {
            state,
            regions: REGIONS,
            submitting: false,
            bucketlistTouched: false,
        };
    },
    computed: {
        settings() { return state.settings; },
        oidc() { return state.oidc; },
        // Show the free-form bucket text input only when there are no saved
        // buckets, or the user explicitly picked "Other ..." in the dropdown.
        showBucketInput() {
            const s = this.settings;
            return !s.buckets.length
                || (s.buckets.length && s.selected_bucket === '' && this.bucketlistTouched);
        },
        canSubmit() {
            const s = this.settings;
            const bucket = s.selected_bucket || s.entered_bucket;
            if (!bucket) return false;
            if (s.auth === 'anon') return true;
            if (s.auth === 'oidc') return this.oidc.signedIn;
            if (!s.cred.accessKeyId || !s.cred.secretAccessKey) return false;
            if (s.auth === 'temp' && !s.cred.sessionToken) return false;
            if (s.auth === 'auth' && s.mfa.use === 'yes' && !s.mfa.code) return false;
            return true;
        },
    },
    methods: {
        onBucketSelectChange() {
            this.bucketlistTouched = true;
            if (this.settings.selected_bucket !== '') {
                this.settings.entered_bucket = '';
            }
        },
        async onSubmit() {
            if (!this.canSubmit || this.submitting) return;
            this.submitting = true;
            try {
                await applySettings();
                this.$emit('close');
            } catch (err) {
                state.view.error = err;
            } finally {
                this.submitting = false;
            }
        },
        signIn() { signInWithOidc(); },
    },
    template: `
    <div class="modal fade in" tabindex="-1" style="display:block;" v-if="show">
      <div class="modal-dialog">
        <div class="modal-content">
          <form @submit.prevent="onSubmit">
            <fieldset>
              <div class="modal-header">
                <h4 class="modal-title">S3 Explorer: Settings</h4>
              </div>
              <div class="modal-body">
                <div class="col-md-18">
                  <div class="panel panel-default">
                    <div class="panel-body">

                      <p><b>Bucket</b>: Please indicate which region and S3 bucket you want to explore.</p>
                      <div class="input-group bottom-marg-10">
                        <span class="input-group-addon">Region</span>
                        <select class="form-control" v-model="settings.region">
                          <option v-for="r in regions" :key="r[0]" :value="r[0]">{{ r[1] }}</option>
                        </select>
                      </div>

                      <div class="input-group bottom-marg-10" v-if="settings.buckets.length">
                        <span class="input-group-addon">Bucket</span>
                        <select class="form-control" v-model="settings.selected_bucket" @change="onBucketSelectChange">
                          <option v-for="b in settings.buckets" :key="b" :value="b">{{ b }}</option>
                          <option value="">Other ...</option>
                        </select>
                      </div>
                      <div class="input-group bottom-marg-10" v-if="showBucketInput">
                        <span class="input-group-addon">Bucket</span>
                        <input v-model="settings.entered_bucket" type="text" class="form-control" placeholder="bucket"/>
                      </div>

                      <p><b>Authentication</b>: Please provide any credentials needed to access the bucket.</p>
                      <div class="input-group bottom-marg-10">
                        <span class="input-group-addon">Authentication</span>
                        <select class="form-control" v-model="settings.auth">
                          <option value="anon">Public Bucket (no authentication needed)</option>
                          <option value="auth">Private Bucket (I have AWS credentials)</option>
                          <option value="temp">Private Bucket (I have temporary AWS credentials)</option>
                          <option value="oidc" v-if="settings.oidcEnabled">Private Bucket (Sign in with OIDC)</option>
                        </select>
                      </div>

                      <div class="input-group bottom-marg-10" v-if="settings.auth==='oidc'">
                        <span class="input-group-addon">Sign-in</span>
                        <div class="form-control" style="height:auto; padding:6px;">
                          <button type="button" class="btn btn-primary btn-sm" @click="signIn" :disabled="oidc.busy">
                            <i class="fa fa-sign-in-alt"></i>
                            <span v-if="!oidc.busy && !oidc.signedIn">Fetch credentials</span>
                            <span v-if="oidc.busy">Signing in...</span>
                            <span v-if="oidc.signedIn && !oidc.busy">Re-fetch credentials</span>
                          </button>
                          <span v-if="oidc.error" class="text-danger">&nbsp;{{ oidc.error }}</span>
                          <span v-if="oidc.expiresAt && !oidc.error" class="text-muted">&nbsp;Expires {{ oidc.expiresAt }}</span>
                        </div>
                      </div>

                      <div class="input-group bottom-marg-10" v-if="settings.auth!=='anon'">
                        <span class="input-group-addon">Access Key ID</span>
                        <input v-model="settings.cred.accessKeyId" type="text" class="form-control"
                               :disabled="settings.auth==='oidc'" placeholder="access key id"/>
                      </div>
                      <div class="input-group bottom-marg-10" v-if="settings.auth!=='anon'">
                        <span class="input-group-addon">Secret Access Key</span>
                        <input v-model="settings.cred.secretAccessKey" type="password" class="form-control"
                               :disabled="settings.auth==='oidc'" placeholder="secret access key"/>
                      </div>
                      <div class="input-group bottom-marg-10" v-if="settings.auth==='temp' || settings.auth==='oidc'">
                        <span class="input-group-addon">Session Token</span>
                        <input v-model="settings.cred.sessionToken" type="text" class="form-control"
                               :disabled="settings.auth==='oidc'" placeholder="session token"/>
                      </div>

                      <div class="input-group bottom-marg-10" v-if="settings.auth==='auth'">
                        <span class="input-group-addon">Multi-Factor</span>
                        <select class="form-control" v-model="settings.mfa.use">
                          <option value="no">No (I do not need to provide an MFA code)</option>
                          <option value="yes">Yes (I need to provide an MFA code)</option>
                        </select>
                      </div>
                      <div class="input-group bottom-marg-10" v-if="settings.auth==='auth' && settings.mfa.use==='yes'">
                        <span class="input-group-addon">MFA Code</span>
                        <input v-model="settings.mfa.code" type="text" class="form-control" placeholder="MFA code"/>
                      </div>

                      <p><b>Options</b>: choose folder-by-folder or a flat view of the whole bucket.</p>
                      <div class="input-group bottom-marg-10">
                        <span class="input-group-addon">Initial View</span>
                        <select class="form-control" v-model="settings.delimiter">
                          <option value="/">Folder (shows folder-by-folder)</option>
                          <option value="">Bucket (shows entire bucket contents)</option>
                        </select>
                      </div>
                      <div class="input-group bottom-marg-10">
                        <span class="input-group-addon">Initial Prefix</span>
                        <input v-model="settings.prefix" type="text" class="form-control" placeholder="prefix e.g. songs/"/>
                      </div>

                    </div>
                  </div>
                </div>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-default" @click="$emit('close')" v-if="state.view.active">Cancel</button>
                <button type="submit" class="btn btn-primary" :disabled="!canSubmit || submitting">
                  <i class="fa fa-cloud-download-alt fa-lg"></i>&nbsp;
                  <span v-if="!submitting">Query S3</span><span v-else>Querying...</span>
                </button>
              </div>
            </fieldset>
          </form>
        </div>
      </div>
    </div>
    `,
};
