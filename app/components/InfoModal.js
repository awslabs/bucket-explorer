// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Info modal: shows the bucket's CORS configuration and bucket policy.
// Replaces the AngularJS InfoController (About/CORS/Policy tabs).

import { state } from '../store.js';
import { getBucketPolicy, getBucketCors, normalizeAwsError } from '../s3-service.js';

export default {
    props: { show: { type: Boolean, default: false } },
    emits: ['close'],
    data() {
        return {
            state, tab: 'about', policyText: '', corsText: '', loading: false,
        };
    },
    watch: {
        show(open) {
            if (open && state.view.bucket) this.load();
        },
    },
    methods: {
        async load() {
            this.loading = true;
            this.policyText = '';
            this.corsText = '';
            const bucket = state.view.bucket;
            try {
                const data = await getBucketPolicy(bucket);
                this.policyText = JSON.stringify(JSON.parse(data.Policy.trim()), null, 2);
            } catch (rawErr) {
                const err = normalizeAwsError(rawErr);
                this.policyText = (err.code === 'NoSuchBucketPolicy' || err.name === 'NoSuchBucketPolicy')
                    ? 'No bucket policy.' : JSON.stringify(err);
            }
            try {
                const data = await getBucketCors(bucket);
                this.corsText = JSON.stringify(data.CORSRules, null, 2);
            } catch (rawErr) {
                const err = normalizeAwsError(rawErr);
                this.corsText = (err.code === 'NoSuchCORSConfiguration' || err.name === 'NoSuchCORSConfiguration')
                    ? 'This bucket has no CORS configuration.' : JSON.stringify(err);
            }
            this.loading = false;
        },
    },
    template: `
    <div class="modal fade show" tabindex="-1" style="display:block;" v-if="show">
      <div class="modal-dialog modal-lg modal-dialog-centered modal-dialog-scrollable">
        <div class="modal-content">
          <div class="modal-header">
            <h5 class="modal-title"><i class="fa fa-info-circle be-title-icon" aria-hidden="true"></i>{{ state.view.bucket }}</h5>
            <button type="button" class="btn-close" aria-label="Close" @click="$emit('close')"></button>
          </div>
          <div class="modal-body">
            <ul class="nav nav-pills be-tabs" role="tablist">
              <li class="nav-item" role="presentation"><a class="nav-link" :class="{ active: tab==='about' }" href="#" role="tab" @click.prevent="tab='about'">About</a></li>
              <li class="nav-item" role="presentation"><a class="nav-link" :class="{ active: tab==='cors' }" href="#" role="tab" @click.prevent="tab='cors'">CORS</a></li>
              <li class="nav-item" role="presentation"><a class="nav-link" :class="{ active: tab==='policy' }" href="#" role="tab" @click.prevent="tab='policy'">Bucket policy</a></li>
            </ul>
            <div class="be-tab-content">
              <div v-if="tab==='about'">
                <p>Bucket Explorer uses the AWS SDK for JavaScript in the browser to view the contents of an S3 bucket. Everything runs in this tab; nothing is sent anywhere but S3.</p>
                <p class="mb-0">To upload, drop files anywhere on the page or use the upload buttons in the top bar. To download or delete, tick the rows and use the buttons that appear.</p>
              </div>
              <div v-if="tab==='cors'">
                <p class="be-muted">CORS configuration<span v-if="loading"> &middot; loading...</span></p>
                <pre class="be-code">{{ corsText }}</pre>
              </div>
              <div v-if="tab==='policy'">
                <p class="be-muted">Bucket policy<span v-if="loading"> &middot; loading...</span></p>
                <pre class="be-code">{{ policyText }}</pre>
              </div>
            </div>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-secondary" @click="$emit('close')">Close</button>
          </div>
        </div>
      </div>
    </div>
    `,
};
