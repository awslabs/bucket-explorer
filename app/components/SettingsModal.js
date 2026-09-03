// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Settings modal: region, bucket, authentication mode, OIDC sign-in.
// Replaces the AngularJS SettingsController + the ng-show/ng-hide markup.
// Conditional credential fields use v-if (not v-show) so hidden required
// inputs never block submission.

import { state, applySettings, signInWithOidc, selectRole } from '../store.js';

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
            // OIDC: require credentials to have actually been obtained (a
            // session token is present) and no fetch in flight -- in
            // role-selection mode "signed in" precedes picking a role.
            if (s.auth === 'oidc') return this.oidc.signedIn && !!s.cred.sessionToken && !this.oidc.busy;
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
        // Role-selection mode: re-vend credentials for the chosen role. The
        // store is the source of truth for the active selection, so we pass the
        // event value rather than v-model-ing state directly (a failed switch
        // then leaves the previous selection intact).
        onRoleChange(e) { selectRole(e.target.value); },
    },
    template: `
    <div class="modal fade show" tabindex="-1" style="display:block;" v-if="show">
      <div class="modal-dialog modal-lg">
        <div class="modal-content">
          <form @submit.prevent="onSubmit">
            <fieldset>
              <div class="modal-header">
                <h4 class="modal-title">Bucket Explorer: Settings</h4>
              </div>
              <div class="modal-body">

                    <p><b>Bucket</b>: Please indicate which region and S3 bucket you want to explore.</p>
                    <div class="input-group bottom-marg-10">
                      <span class="input-group-text">Region</span>
                      <select class="form-select" v-model="settings.region">
                        <option v-for="r in regions" :key="r[0]" :value="r[0]">{{ r[1] }}</option>
                      </select>
                    </div>

                    <div class="input-group bottom-marg-10" v-if="settings.buckets.length">
                      <span class="input-group-text">Bucket</span>
                      <select class="form-select" v-model="settings.selected_bucket" @change="onBucketSelectChange">
                        <option v-for="b in settings.buckets" :key="b" :value="b">{{ b }}</option>
                        <option value="">Other ...</option>
                      </select>
                    </div>
                    <div class="input-group bottom-marg-10" v-if="showBucketInput">
                      <span class="input-group-text">Bucket</span>
                      <input v-model="settings.entered_bucket" type="text" class="form-control" placeholder="bucket"/>
                    </div>

                    <p><b>Authentication</b>: Please provide any credentials needed to access the bucket.</p>
                    <div class="input-group bottom-marg-10">
                      <span class="input-group-text">Authentication</span>
                      <select class="form-select" v-model="settings.auth">
                        <option value="auth">Private Bucket (I have AWS credentials)</option>
                        <option value="temp">Private Bucket (I have temporary AWS credentials)</option>
                        <option value="oidc" v-if="settings.oidcEnabled">Private Bucket (Sign in with OIDC)</option>
                      </select>
                    </div>

                    <div class="bottom-marg-10" v-if="settings.auth==='oidc'">
                      <button type="button" class="btn btn-primary btn-sm" @click="signIn" :disabled="oidc.busy">
                        <i class="fa fa-sign-in-alt"></i>
                        <span v-if="!oidc.busy && !oidc.signedIn">Fetch credentials</span>
                        <span v-if="oidc.busy">Signing in...</span>
                        <span v-if="oidc.signedIn && !oidc.busy">Re-fetch credentials</span>
                      </button>
                      <span v-if="oidc.error" class="text-danger">&nbsp;{{ oidc.error }}</span>
                      <span v-if="oidc.expiresAt && !oidc.error" class="text-muted">&nbsp;Expires {{ oidc.expiresAt }}</span>
                    </div>

                    <div class="input-group bottom-marg-10"
                         v-if="settings.auth==='oidc' && settings.roleSelection && oidc.roles.length">
                      <span class="input-group-text">Role</span>
                      <select class="form-select" :value="oidc.selectedArn" @change="onRoleChange($event)" :disabled="oidc.busy">
                        <option v-for="r in oidc.roles" :key="r.arn" :value="r.arn">{{ r.role }}</option>
                      </select>
                    </div>

                    <div class="input-group bottom-marg-10">
                      <span class="input-group-text">Access Key ID</span>
                      <input v-model="settings.cred.accessKeyId" type="text" class="form-control"
                             :disabled="settings.auth==='oidc'" placeholder="access key id"/>
                    </div>
                    <div class="input-group bottom-marg-10">
                      <span class="input-group-text">Secret Access Key</span>
                      <input v-model="settings.cred.secretAccessKey" type="password" class="form-control"
                             :disabled="settings.auth==='oidc'" placeholder="secret access key"/>
                    </div>
                    <div class="input-group bottom-marg-10" v-if="settings.auth==='temp' || settings.auth==='oidc'">
                      <span class="input-group-text">Session Token</span>
                      <input v-model="settings.cred.sessionToken" type="text" class="form-control"
                             :disabled="settings.auth==='oidc'" placeholder="session token"/>
                    </div>

                    <div class="input-group bottom-marg-10" v-if="settings.auth==='auth'">
                      <span class="input-group-text">Multi-Factor</span>
                      <select class="form-select" v-model="settings.mfa.use">
                        <option value="no">No (I do not need to provide an MFA code)</option>
                        <option value="yes">Yes (I need to provide an MFA code)</option>
                      </select>
                    </div>
                    <div class="input-group bottom-marg-10" v-if="settings.auth==='auth' && settings.mfa.use==='yes'">
                      <span class="input-group-text">MFA Code</span>
                      <input v-model="settings.mfa.code" type="text" class="form-control" placeholder="MFA code"/>
                    </div>

                    <p><b>Options</b>: choose folder-by-folder or a flat view of the whole bucket.</p>
                    <div class="input-group bottom-marg-10">
                      <span class="input-group-text">Initial View</span>
                      <select class="form-select" v-model="settings.delimiter">
                        <option value="/">Folder (shows folder-by-folder)</option>
                        <option value="">Bucket (shows entire bucket contents)</option>
                      </select>
                    </div>
                    <div class="input-group bottom-marg-10">
                      <span class="input-group-text">Initial Prefix</span>
                      <input v-model="settings.prefix" type="text" class="form-control" placeholder="prefix e.g. songs/"/>
                    </div>

              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-secondary" @click="$emit('close')" v-if="state.view.active">Cancel</button>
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
