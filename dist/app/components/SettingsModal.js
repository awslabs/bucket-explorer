// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Settings dialog: region, bucket, authentication, OIDC sign-in. Conditional
// credential fields use v-if (not v-show) so hidden required inputs never
// block submission.
//
// Bucket check: a line under the bucket field says whether region + bucket +
// credentials work before Open bucket is clicked (see probeBucket()). Never on
// a keystroke: the check is a SIGNED request, so a half-typed "acme" would
// reach whoever owns "acme", whose logs record the caller's IAM principal. It
// runs on blur, on picking a saved bucket, on a region change, or once the
// credentials are complete, and only for a valid name. Advisory: only an
// invalid name disables Open bucket.

import { state, applySettings, signInWithOidc, selectRole } from '../store.js';
import { bucketNameProblem, probeBucket } from '../s3-service.js';

// Wait after a credential/prefix edit, so a half-typed secret never yields a
// false "refused".
export const CHECK_DEBOUNCE_MS = 600;

// Access key IDs are 16-128 uppercase alphanumerics; secret keys are 40 chars.
// Anything shorter is still being typed.
const KEY_ID = /^[A-Z0-9]{16,128}$/;
const MIN_SECRET_LENGTH = 40;

// For the amber line.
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
            submitError: null,
            bucketlistTouched: false,
            // Bucket check. A result shows only while check.key still matches the form.
            bucketBlurred: false,
            check: { key: null, state: 'idle', code: '' },
            checkTimer: null,
            // The in-flight check's AbortController; a run may only write its
            // result while this is still its controller (late answers drop).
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
        // MFA: the working credentials only exist after GetSessionToken with
        // the code, which a probe must not spend; the raw keys would report a
        // misleading "refused" under an MFA-requiring policy.
        checkWaitsForMfa() {
            return this.settings.auth === 'auth' && this.settings.mfa.use === 'yes';
        },
        // What a check may sign with (same shape applySettings() builds), or
        // null while incomplete.
        checkCredentials() {
            const s = this.settings;
            // Long-term keys disabled: nothing to check.
            if (s.auth === 'auth' && !s.allowAccessKeys) return null;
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
        // Free-form input only with no saved buckets, or after "Other ...".
        showBucketInput() {
            const s = this.settings;
            return !s.buckets.length
                || (s.buckets.length && s.selected_bucket === '' && this.bucketlistTouched);
        },
        canSubmit() {
            const s = this.settings;
            const bucket = s.selected_bucket || s.entered_bucket;
            if (!bucket) return false;
            // The only check result that blocks: a name S3 can never accept.
            // "Unreachable" stays advisory; Open bucket reports the real error.
            if (this.bucketNameIssue) return false;
            // Long-term keys disabled and the method hidden, so never submit a stale 'auth'.
            if (s.auth === 'auth' && !s.allowAccessKeys) return false;
            // OIDC: credentials obtained (session token present) and nothing in
            // flight -- in role-selection mode "signed in" precedes the role.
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
                this.submitError = null;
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
        // Check after `delay` ms, replacing any pending one; nothing when there
        // is nothing to check. `force` (explicit actions: blur, picking a
        // bucket) re-checks a non-green result for the same inputs, since the
        // bucket's CORS or policy may just have been fixed elsewhere.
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
        // Abort the request in flight and clear its "checking" state, or a
        // later check of the same inputs would wait for it forever.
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
            // Same inputs already answering or answered: no second request.
            // Only an explicit action re-checks, and never a green result.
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
            // A newer check or a close replaced the controller: this answer is
            // for inputs the form no longer holds.
            if (this.checkController !== controller) return;
            this.checkController = null;
            this.check = { key, state: result.state, code: result.code || '' };
        },
        async onSubmit() {
            if (!this.canSubmit || this.submitting) return;
            this.submitting = true;
            this.submitError = null;
            try {
                await applySettings();
                this.$emit('close');
            } catch (err) {
                // Shown here: the object table's error alert is hidden while Settings is open.
                this.submitError = (err && err.message) || String(err);
            } finally {
                this.submitting = false;
            }
        },
        signIn() { signInWithOidc(); },
        // The store owns the active role, so the event value is passed rather
        // than v-model-ed: a failed switch leaves the previous selection intact.
        onRoleChange(e) { selectRole(e.target.value); },
    },
    template: `
    <div class="modal fade show" tabindex="-1" style="display:block;" v-if="show">
      <div class="modal-dialog modal-lg modal-dialog-centered modal-dialog-scrollable">
        <form class="modal-content" @submit.prevent="onSubmit">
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
                        <option value="auth" v-if="settings.allowAccessKeys">AWS access keys (long-term, not recommended)</option>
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
                  <p class="be-form-hint">Browse folder by folder, or list every object flat (folder placeholders hidden).</p>
                  <div class="row g-3">
                    <div class="col-md-6">
                      <label class="form-label" for="st-view">Initial view</label>
                      <select id="st-view" class="form-select" v-model="settings.delimiter">
                        <option value="/">Folders (one level at a time)</option>
                        <option value="">Flat (all objects, no folders)</option>
                      </select>
                    </div>
                    <div class="col-md-6">
                      <label class="form-label" for="st-prefix">Start in prefix <span class="be-optional">optional</span></label>
                      <input id="st-prefix" v-model="settings.prefix" type="text" class="form-control be-mono" placeholder="e.g. photos/2026/"/>
                    </div>
                  </div>
                </section>

              </div>
              <!-- Outside the scrolling body, so it stays in view at any scroll position. -->
              <div v-if="submitError" class="alert alert-danger be-alert mb-3" role="alert">
                <i class="fa fa-exclamation-circle" aria-hidden="true"></i>&nbsp;{{ submitError }}
              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-secondary" @click="$emit('close')" v-if="state.view.active">Cancel</button>
                <button type="submit" class="btn btn-primary" :disabled="!canSubmit || submitting">
                  <i class="fa fa-folder-open" aria-hidden="true"></i>&nbsp;
                  <span v-if="!submitting">Open bucket</span><span v-else>Opening...</span>
                </button>
              </div>
        </form>
      </div>
    </div>
    `,
};
