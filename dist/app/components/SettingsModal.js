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
      <div class="modal-dialog modal-lg modal-dialog-centered modal-dialog-scrollable">
        <div class="modal-content">
          <form @submit.prevent="onSubmit">
            <fieldset>
              <div class="modal-header">
                <h5 class="modal-title"><i class="fa fa-cog be-title-icon" aria-hidden="true"></i>Settings</h5>
                <button type="button" class="btn-close" aria-label="Close" @click="$emit('close')" v-if="state.view.active"></button>
              </div>
              <div class="modal-body be-form">

                <section class="be-form-section">
                  <h6 class="be-form-heading"><i class="fa fa-database" aria-hidden="true"></i>Bucket</h6>
                  <p class="be-form-hint">Which region and S3 bucket do you want to explore?</p>
                  <div class="row g-3">
                    <div class="col-md-5">
                      <label class="form-label" for="st-region">Region</label>
                      <select id="st-region" class="form-select" v-model="settings.region">
                        <option v-for="r in regions" :key="r[0]" :value="r[0]">{{ r[1] }}</option>
                      </select>
                    </div>
                    <div class="col-md-7" v-if="settings.buckets.length">
                      <label class="form-label" for="st-bucket-list">Bucket</label>
                      <select id="st-bucket-list" class="form-select" v-model="settings.selected_bucket" @change="onBucketSelectChange">
                        <option v-for="b in settings.buckets" :key="b" :value="b">{{ b }}</option>
                        <option value="">Other ...</option>
                      </select>
                    </div>
                    <div class="col-md-7" v-if="showBucketInput">
                      <label class="form-label" for="st-bucket">Bucket{{ settings.buckets.length ? ' name' : '' }}</label>
                      <input id="st-bucket" v-model="settings.entered_bucket" type="text" class="form-control" placeholder="my-bucket"/>
                    </div>
                  </div>
                </section>

                <section class="be-form-section">
                  <h6 class="be-form-heading"><i class="fa fa-key" aria-hidden="true"></i>Authentication</h6>
                  <p class="be-form-hint">How should Bucket Explorer get credentials for the bucket?</p>
                  <div class="row g-3">
                    <div class="col-12">
                      <label class="form-label" for="st-auth">Method</label>
                      <select id="st-auth" class="form-select" v-model="settings.auth">
                        <option value="auth">AWS access keys</option>
                        <option value="temp">Temporary credentials (access keys + session token)</option>
                        <option value="oidc" v-if="settings.oidcEnabled">Sign in with your identity provider (OIDC)</option>
                      </select>
                    </div>

                    <div class="col-12" v-if="settings.auth==='oidc'">
                      <div class="be-oidc-row">
                        <button type="button" class="btn btn-primary" @click="signIn" :disabled="oidc.busy">
                          <i class="fa fa-sign-in-alt" aria-hidden="true"></i>&nbsp;
                          <span v-if="!oidc.busy && !oidc.signedIn">Sign in</span>
                          <span v-if="oidc.busy">Signing in...</span>
                          <span v-if="oidc.signedIn && !oidc.busy">Sign in again</span>
                        </button>
                        <span v-if="oidc.error" class="text-danger">{{ oidc.error }}</span>
                        <span v-else-if="oidc.signedIn && oidc.expiresAt" class="be-pill be-pill-ok">
                          <i class="fa fa-check" aria-hidden="true"></i>Signed in &middot; expires {{ oidc.expiresAt }}
                        </span>
                      </div>
                    </div>

                    <div class="col-12" v-if="settings.auth==='oidc' && settings.roleSelection && oidc.roles.length">
                      <label class="form-label" for="st-role">Role</label>
                      <select id="st-role" class="form-select" :value="oidc.selectedArn" @change="onRoleChange($event)" :disabled="oidc.busy">
                        <option v-for="r in oidc.roles" :key="r.arn" :value="r.arn">{{ r.role }}</option>
                      </select>
                    </div>

                    <div class="col-md-6">
                      <label class="form-label" for="st-akid">Access key ID</label>
                      <input id="st-akid" v-model="settings.cred.accessKeyId" type="text" class="form-control be-mono"
                             autocomplete="off" spellcheck="false"
                             :disabled="settings.auth==='oidc'" placeholder="AKIA..."/>
                    </div>
                    <div class="col-md-6">
                      <label class="form-label" for="st-secret">Secret access key</label>
                      <input id="st-secret" v-model="settings.cred.secretAccessKey" type="password" class="form-control be-mono"
                             autocomplete="off"
                             :disabled="settings.auth==='oidc'" placeholder="secret access key"/>
                    </div>
                    <div class="col-12" v-if="settings.auth==='temp' || settings.auth==='oidc'">
                      <label class="form-label" for="st-token">Session token</label>
                      <input id="st-token" v-model="settings.cred.sessionToken" type="text" class="form-control be-mono"
                             autocomplete="off" spellcheck="false"
                             :disabled="settings.auth==='oidc'" placeholder="session token"/>
                    </div>

                    <div class="col-md-6" v-if="settings.auth==='auth'">
                      <label class="form-label" for="st-mfa">Multi-factor authentication</label>
                      <select id="st-mfa" class="form-select" v-model="settings.mfa.use">
                        <option value="no">Not required</option>
                        <option value="yes">I need to enter an MFA code</option>
                      </select>
                    </div>
                    <div class="col-md-6" v-if="settings.auth==='auth' && settings.mfa.use==='yes'">
                      <label class="form-label" for="st-mfa-code">MFA code</label>
                      <input id="st-mfa-code" v-model="settings.mfa.code" type="text" class="form-control be-mono"
                             inputmode="numeric" autocomplete="one-time-code" placeholder="123456"/>
                    </div>
                  </div>
                </section>

                <section class="be-form-section">
                  <h6 class="be-form-heading"><i class="fa fa-sliders" aria-hidden="true"></i>View</h6>
                  <p class="be-form-hint">Browse folder by folder, or list the whole bucket flat.</p>
                  <div class="row g-3">
                    <div class="col-md-6">
                      <label class="form-label" for="st-view">Initial view</label>
                      <select id="st-view" class="form-select" v-model="settings.delimiter">
                        <option value="/">Folders (one level at a time)</option>
                        <option value="">Flat (every object in the bucket)</option>
                      </select>
                    </div>
                    <div class="col-md-6">
                      <label class="form-label" for="st-prefix">Start in prefix <span class="be-optional">optional</span></label>
                      <input id="st-prefix" v-model="settings.prefix" type="text" class="form-control be-mono" placeholder="e.g. photos/2026/"/>
                    </div>
                  </div>
                </section>

              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-secondary" @click="$emit('close')" v-if="state.view.active">Cancel</button>
                <button type="submit" class="btn btn-primary" :disabled="!canSubmit || submitting">
                  <i class="fa fa-folder-open" aria-hidden="true"></i>&nbsp;
                  <span v-if="!submitting">Open bucket</span><span v-else>Opening...</span>
                </button>
              </div>
            </fieldset>
          </form>
        </div>
      </div>
    </div>
    `,
};
