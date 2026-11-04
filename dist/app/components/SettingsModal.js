// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Settings modal: region, bucket, authentication mode, OIDC sign-in.
// Replaces the AngularJS SettingsController + the ng-show/ng-hide markup.
// Conditional credential fields use v-if (not v-show) so hidden required
// inputs never block submission.

//
// Bucket check: a status line under the bucket field says whether the
// region + bucket + credentials combination works, before Open bucket is
// clicked (probeBucket() in s3-service.js explains what a browser can and
// cannot learn). Deliberately NOT on every keystroke: the check is a SIGNED
// request, so a half-typed name like "acme" would reach whoever owns "acme",
// whose access logs can record the caller's IAM principal. It runs when the
// bucket field loses focus, a saved bucket is picked, the region changes, or
// the credentials become complete -- and only for a syntactically valid name.
// It is advisory: only an invalid name disables Open bucket.

import { state, applySettings, signInWithOidc, selectRole } from '../store.js';
import { bucketNameProblem, probeBucket } from '../s3-service.js';

// Delay after a credential/prefix edit before checking, so a half-typed
// secret key never produces a (false) "credentials refused".
export const CHECK_DEBOUNCE_MS = 600;

// AWS access key IDs are 16-128 uppercase alphanumerics; secret access keys
// are 40 characters. Anything shorter is still being typed.
const KEY_ID = /^[A-Z0-9]{16,128}$/;
const MIN_SECRET_LENGTH = 40;

// Why S3 refused the credentials, for the amber line.
const REFUSED_REASONS = {
    AccessDenied: 'access denied (no s3:ListBucket for this bucket or prefix?)',
    AllAccessDisabled: 'all access to this bucket has been disabled',
    InvalidAccessKeyId: 'the access key ID is not known to AWS',
    SignatureDoesNotMatch: 'the secret access key does not match the access key ID',
    ExpiredToken: 'the session token has expired',
    TokenRefreshRequired: 'the session token has expired',
    InvalidToken: 'the session token is not valid',
    RequestTimeTooSkewed: "this computer's clock is too far off",
};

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
            // Bucket check. `check.key` is what was checked; a result only
            // shows while it still matches the form (see bucketStatus).
            bucketBlurred: false,
            check: { key: null, state: 'idle', code: '' },
            checkTimer: null,
            // The AbortController of the check in flight. Also the guard
            // against late answers: a run may only write its result while its
            // controller is still this one.
            checkController: null,
        };
    },
    computed: {
        settings() { return state.settings; },
        oidc() { return state.oidc; },
        bucketName() {
            return this.settings.selected_bucket || this.settings.entered_bucket || '';
        },
        // The region the check (and Open bucket) will use.
        checkRegion() { return this.settings.region || 'us-east-1'; },
        regionLabel() {
            const r = REGIONS.find(([code]) => code === this.checkRegion);
            return r ? `${r[1]}, ${r[0]}` : this.checkRegion;
        },
        bucketNameIssue() { return bucketNameProblem(this.bucketName); },
        // MFA mode: the working credentials only exist after GetSessionToken
        // with the code, and a probe must not spend it -- with the raw keys a
        // policy requiring MFA would report a misleading "refused".
        checkWaitsForMfa() {
            return this.settings.auth === 'auth' && this.settings.mfa.use === 'yes';
        },
        // The credentials a check may sign with, or null while they are not
        // complete. Same shape as applySettings() builds from the form.
        checkCredentials() {
            const s = this.settings;
            if (this.checkWaitsForMfa) return null;
            if (s.auth === 'oidc' && (!this.oidc.signedIn || this.oidc.busy || !s.cred.sessionToken)) return null;
            const { accessKeyId, secretAccessKey, sessionToken } = s.cred;
            if (!KEY_ID.test(accessKeyId || '') || (secretAccessKey || '').length < MIN_SECRET_LENGTH) return null;
            if (s.auth === 'temp' && !sessionToken) return null;
            return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
        },
        // Everything a check depends on, as one string; null = nothing to check.
        checkKey() {
            if (!this.bucketName || this.bucketNameIssue) return null;
            const c = this.checkCredentials;
            if (!c) return null;
            const s = this.settings;
            return [this.checkRegion, this.bucketName, s.prefix || '', s.delimiter || '',
                c.accessKeyId, c.secretAccessKey, c.sessionToken || ''].join('\n');
        },
        // Fingerprint of the credential inputs: its change triggers a check.
        credentialsFingerprint() {
            const s = this.settings;
            return [s.auth, s.mfa.use, s.cred.accessKeyId, s.cred.secretAccessKey,
                s.cred.sessionToken, this.oidc.signedIn, this.oidc.busy].join('\n');
        },
        // The line under the bucket field: { kind, icon, text, hint } or null.
        bucketStatus() {
            const name = this.bucketName;
            if (!name) return null;
            const fromList = !!this.settings.selected_bucket;
            if (this.bucketNameIssue) {
                if (!this.bucketBlurred && !fromList) return null; // still typing
                return { kind: 'danger', icon: 'fa-circle-xmark', text: `Not a valid bucket name: ${this.bucketNameIssue}.` };
            }
            if (this.checkWaitsForMfa) {
                return { kind: 'neutral', icon: 'fa-circle-info', text: 'Checked when you open the bucket (the MFA code is only used then).' };
            }
            if (!this.checkCredentials) {
                const text = this.settings.auth === 'oidc'
                    ? 'Checked once you are signed in.'
                    : 'Checked once the credentials are entered.';
                return { kind: 'neutral', icon: 'fa-circle-info', text };
            }
            if (this.check.key !== this.checkKey || this.check.state === 'idle') {
                // Typed but not left yet: say nothing until the check runs.
                return null;
            }
            const where = this.regionLabel;
            switch (this.check.state) {
            case 'checking':
                return { kind: 'neutral', icon: 'fa-circle-notch fa-spin', text: `Checking the bucket in ${where}...` };
            case 'ok':
                return { kind: 'ok', icon: 'fa-circle-check', text: `Bucket found in ${where}.` };
            case 'refused':
                return {
                    kind: 'warn',
                    icon: 'fa-triangle-exclamation',
                    text: `The bucket exists, but these credentials were refused: ${REFUSED_REASONS[this.check.code] || this.check.code || 'access denied'}.`,
                };
            case 'missing':
                return { kind: 'danger', icon: 'fa-circle-xmark', text: 'No bucket with this name exists.' };
            case 'wrong-region':
                return { kind: 'danger', icon: 'fa-circle-xmark', text: `The bucket is not in ${where}.`, hint: 'Pick the region the bucket was created in.' };
            case 'invalid-name':
                return { kind: 'danger', icon: 'fa-circle-xmark', text: 'S3 rejected this bucket name.' };
            case 'unreachable':
                return {
                    kind: 'danger',
                    icon: 'fa-circle-xmark',
                    text: `Can't reach this bucket in ${where}.`,
                    hint: 'It may not exist, it may be in another region, or its CORS rules may not allow this site.',
                };
            default:
                return { kind: 'warn', icon: 'fa-triangle-exclamation', text: `Couldn't check the bucket${this.check.code ? ` (${this.check.code})` : ''}.` };
            }
        },
        // Bootstrap's green/red field border, matching the status line.
        bucketFieldClass() {
            const st = this.bucketStatus;
            if (!st) return null;
            if (st.kind === 'ok') return 'is-valid';
            if (st.kind === 'danger') return 'is-invalid';
            return null;
        },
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
            // The only bucket-check result that blocks: a name S3 can never
            // accept. "Unreachable" etc. stay advisory -- Open bucket reports
            // the real error, and a network blip must not prevent trying.
            if (this.bucketNameIssue) return false;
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
    watch: {
        show(open) {
            if (open) {
                this.bucketBlurred = false;
                this.scheduleCheck(0); // e.g. reopened with a bucket already chosen
            } else {
                this.cancelCheck();
            }
        },
        'settings.region'() { this.scheduleCheck(0); },
        'settings.prefix'() { this.scheduleCheck(CHECK_DEBOUNCE_MS); },
        'settings.delimiter'() { this.scheduleCheck(0); },
        credentialsFingerprint() { this.scheduleCheck(CHECK_DEBOUNCE_MS); },
    },
    beforeUnmount() {
        this.cancelCheck();
    },
    methods: {
        onBucketSelectChange() {
            this.bucketlistTouched = true;
            if (this.settings.selected_bucket !== '') {
                this.settings.entered_bucket = '';
            }
            this.scheduleCheck(0, { force: true });
        },
        onBucketBlur() {
            this.bucketBlurred = true;
            this.scheduleCheck(0, { force: true });
        },
        // Run a check after `delay` ms, replacing any pending one. Nothing is
        // scheduled when there is nothing to check (invalid name, incomplete
        // credentials, MFA mode). `force` re-checks a finished non-green result
        // for the same inputs -- used by the explicit actions (leaving the
        // field, picking a bucket), since the bucket's CORS or policy may have
        // just been fixed elsewhere.
        scheduleCheck(delay, { force = false } = {}) {
            clearTimeout(this.checkTimer);
            this.checkTimer = null;
            if (!this.checkKey) {
                this.abortCheck();
                return;
            }
            this.checkTimer = setTimeout(() => {
                this.checkTimer = null;
                this.runCheck({ force });
            }, delay);
        },
        // Abort the request in flight, if any. Its "checking" state is cleared
        // too, or a later check of the same inputs would wait for it forever.
        abortCheck() {
            if (this.checkController) {
                try { this.checkController.abort(); } catch { /* ignore */ }
                this.checkController = null;
            }
            if (this.check.state === 'checking') {
                this.check = { key: null, state: 'idle', code: '' };
            }
        },
        cancelCheck() {
            clearTimeout(this.checkTimer);
            this.checkTimer = null;
            this.abortCheck(); // clears checkController: an in-flight answer can no longer land
        },
        async runCheck({ force = false } = {}) {
            const key = this.checkKey;
            if (!key) return;
            // Already answering, or already answered, for exactly these inputs:
            // no second request. Only an explicit action re-checks, and never
            // a green result.
            if (this.check.key === key) {
                const st = this.check.state;
                if (st === 'checking' || st === 'ok') return;
                if (st !== 'idle' && !force) return;
            }
            this.abortCheck();
            const controller = new AbortController();
            this.checkController = controller;
            this.check = { key, state: 'checking', code: '' };
            const s = this.settings;
            const result = await probeBucket({
                bucket: this.bucketName,
                region: this.checkRegion,
                credentials: this.checkCredentials,
                prefix: s.prefix || '',
                delimiter: s.delimiter || '',
                signal: controller.signal,
            });
            // A newer check (or a close) replaced or cleared the controller:
            // this answer is for inputs the form no longer holds. Drop it.
            // (Does not rely on probeBucket noticing the abort.)
            if (this.checkController !== controller) return;
            this.checkController = null;
            this.check = { key, state: result.state, code: result.code || '' };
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
                      <select id="st-bucket-list" class="form-select" v-model="settings.selected_bucket" @change="onBucketSelectChange"
                              :class="settings.selected_bucket ? bucketFieldClass : null"
                              :aria-describedby="settings.selected_bucket && bucketStatus ? 'st-bucket-status' : null">
                        <option v-for="b in settings.buckets" :key="b" :value="b">{{ b }}</option>
                        <option value="">Other ...</option>
                      </select>
                      <div v-if="settings.selected_bucket && bucketStatus" id="st-bucket-status"
                           class="be-field-status" :class="'be-field-status-' + bucketStatus.kind" role="status" aria-live="polite">
                        <i class="fa" :class="bucketStatus.icon" aria-hidden="true"></i>
                        <span>{{ bucketStatus.text }}<span v-if="bucketStatus.hint" class="be-field-status-hint">{{ bucketStatus.hint }}</span></span>
                      </div>
                    </div>
                    <div class="col-md-7" v-if="showBucketInput">
                      <label class="form-label" for="st-bucket">Bucket{{ settings.buckets.length ? ' name' : '' }}</label>
                      <input id="st-bucket" v-model.trim="settings.entered_bucket" type="text" class="form-control" placeholder="my-bucket"
                             autocomplete="off" spellcheck="false" @blur="onBucketBlur"
                             :class="!settings.selected_bucket ? bucketFieldClass : null"
                             :aria-invalid="!settings.selected_bucket && bucketFieldClass === 'is-invalid' ? 'true' : null"
                             :aria-describedby="!settings.selected_bucket && bucketStatus ? 'st-bucket-status' : null"/>
                      <div v-if="!settings.selected_bucket && bucketStatus" id="st-bucket-status"
                           class="be-field-status" :class="'be-field-status-' + bucketStatus.kind" role="status" aria-live="polite">
                        <i class="fa" :class="bucketStatus.icon" aria-hidden="true"></i>
                        <span>{{ bucketStatus.text }}<span v-if="bucketStatus.hint" class="be-field-status-hint">{{ bucketStatus.hint }}</span></span>
                      </div>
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
