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
      <div class="modal-dialog">
        <div class="modal-content">
          <div class="modal-header">
            <h4 class="modal-title">Bucket Explorer: Information</h4>
            <button type="button" class="btn-close btn-close-white" aria-label="Close" @click="$emit('close')"></button>
          </div>
          <div class="modal-body">
            <ul class="nav nav-tabs">
              <li class="nav-item"><a class="nav-link" :class="{ active: tab==='about' }" href="#" @click.prevent="tab='about'">About</a></li>
              <li class="nav-item"><a class="nav-link" :class="{ active: tab==='cors' }" href="#" @click.prevent="tab='cors'">CORS</a></li>
              <li class="nav-item"><a class="nav-link" :class="{ active: tab==='policy' }" href="#" @click.prevent="tab='policy'">Bucket Policy</a></li>
            </ul>
            <div class="tab-content" style="padding-top:10px;">
              <div v-if="tab==='about'">
                <p>Bucket Explorer uses the AWS SDK for JavaScript in the browser to view the contents of an S3 bucket.</p>
                <p>To upload files, drag &amp; drop them onto the table. To delete, select rows with the checkboxes and click the trash icon.</p>
              </div>
              <div v-if="tab==='cors'">
                <p>CORS configuration for {{ state.view.bucket }}<span v-if="loading"> (loading...)</span>:</p>
                <pre>{{ corsText }}</pre>
              </div>
              <div v-if="tab==='policy'">
                <p>Bucket policy for {{ state.view.bucket }}<span v-if="loading"> (loading...)</span>:</p>
                <pre>{{ policyText }}</pre>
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
