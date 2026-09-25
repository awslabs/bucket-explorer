// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Object table + breadcrumb. Replaces the AngularJS ViewController plus the
// jQuery/DataTables table. Folders sort before objects; clicking a folder
// navigates into it; clicking an object opens it in a new tab via a
// short-lived pre-signed URL whose Content-Type is pinned by the app, not
// taken from the object (see getSignedOpenUrl): types that can be shown
// safely render inline, everything else downloads.

import { state, navigateTo } from '../store.js';
import {
    getSignedOpenUrl, bytesToSize,
    fullpath2filename, prefix2folder, fullpath2pathname, mapStorage, normalizeAwsError,
} from '../s3-service.js';
import { fromNow, formatTimestamp } from '../date-utils.js';

export default {
    data() {
        return { state, hideFolders: false };
    },
    computed: {
        view() { return state.view; },
        breadcrumbs() {
            // [{ label, prefix }] from bucket + prefix segments.
            const crumbs = [{ label: state.view.bucket, prefix: '' }];
            const prefix = state.view.prefix || '';
            if (prefix) {
                const parts = prefix.replace(/\/$/, '').split('/');
                let build = '';
                for (const part of parts) {
                    build += `${part}/`;
                    crumbs.push({ label: part, prefix: build });
                }
            }
            return crumbs;
        },
        rows() {
            const items = state.view.objects.filter(o => !(this.hideFolders && o.isFolder));
            // Folders first, then by key (case-insensitive).
            return [...items].sort((a, b) => {
                const ax = (a.isFolder ? '0-' : '1-') + a.key.toLowerCase();
                const bx = (b.isFolder ? '0-' : '1-') + b.key.toLowerCase();
                return ax < bx ? -1 : (ax > bx ? 1 : 0);
            });
        },
    },
    methods: {
        isSelected(row) {
            return state.view.selected.includes(row.key);
        },
        toggleSelect(row) {
            const idx = state.view.selected.indexOf(row.key);
            if (idx === -1) state.view.selected.push(row.key);
            else state.view.selected.splice(idx, 1);
        },
        displayName(row) {
            if (row.isFolder) {
                // In flat (bucket) view show full prefix; in folder view show leaf.
                return state.settings.prefix && row.key.startsWith(state.settings.prefix)
                    ? prefix2folder(row.key)
                    : (state.settings.delimiter ? prefix2folder(row.key) : row.key);
            }
            return fullpath2filename(row.key);
        },
        folderColumn(row) {
            return row.isFolder ? '' : fullpath2pathname(row.key);
        },
        fromNow(d) {
            return fromNow(d);
        },
        timestamp(d) {
            return formatTimestamp(d);
        },
        sizeText(row) {
            return row.size != null ? bytesToSize(row.size) : '';
        },
        storageText(row) {
            return row.storageClass ? (mapStorage[row.storageClass] || row.storageClass) : '';
        },
        onRowClick(row) {
            if (row.isFolder) {
                navigateTo(row.key);
            } else {
                this.openObject(row);
            }
        },
        async openObject(row) {
            try {
                const url = await getSignedOpenUrl(state.view.bucket, row.key);
                window.open(url, '_blank', 'noopener,noreferrer');
            } catch (err) {
                state.view.error = normalizeAwsError(err);
            }
        },
        crumbClick(crumb) {
            navigateTo(crumb.prefix);
        },
    },
    template: `
    <div>
      <div class="clearfix" style="margin-bottom:8px;">
        <ol id="breadcrumb" class="breadcrumb float-start" style="margin-bottom:0;">
          <li v-for="(c, i) in breadcrumbs" :key="i" class="breadcrumb-item" :class="{ active: i === breadcrumbs.length - 1 }">
            <a v-if="i !== breadcrumbs.length - 1" href="#" @click.prevent="crumbClick(c)">{{ c.label }}</a>
            <span v-else>{{ c.label }}</span>
          </li>
        </ol>
        <div class="float-end" style="padding-top:4px;">
          <label style="font-weight:normal; margin-right:10px;">
            <input type="checkbox" v-model="hideFolders"/> Hide folders
          </label>
          <span v-if="view.loading" class="text-muted">Loading...&nbsp;</span>
          <span class="badge bg-secondary" title="Object count"
                v-text="view.selected.length ? (view.selected.length + ' of ' + view.objectCount) : view.objectCount"></span>
        </div>
      </div>

      <div v-if="view.error" class="alert alert-danger">
        Error: {{ view.error.message || view.error.code || view.error }}
      </div>

      <table class="table table-bordered table-hover table-striped" style="width:100%;">
        <thead>
          <tr>
            <th class="text-center col-fixed">Select</th>
            <th class="col-key">Object</th>
            <th class="col-fixed">Folder</th>
            <th class="col-fixed">Last Modified</th>
            <th class="col-fixed">Timestamp</th>
            <th class="col-fixed">Class</th>
            <th class="col-fixed">Size</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.key" :class="{ selected: isSelected(row) }">
            <td class="text-center col-fixed">
              <input type="checkbox" :checked="isSelected(row)" @change="toggleSelect(row)"/>
            </td>
            <td class="col-key">
              <a href="#" @click.prevent="onRowClick(row)">{{ displayName(row) }}</a>
            </td>
            <td class="col-fixed">{{ folderColumn(row) }}</td>
            <td class="col-fixed">{{ fromNow(row.lastModified) }}</td>
            <td class="col-fixed">{{ timestamp(row.lastModified) }}</td>
            <td class="col-fixed">{{ storageText(row) }}</td>
            <td class="col-fixed">{{ sizeText(row) }}</td>
          </tr>
          <tr v-if="!rows.length && !view.loading">
            <td colspan="7" class="text-center text-muted">No objects</td>
          </tr>
        </tbody>
      </table>
    </div>
    `,
};
