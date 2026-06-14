// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Object table + breadcrumb. Replaces the AngularJS ViewController plus the
// jQuery/DataTables table. Folders sort before objects; clicking a folder
// navigates into it; clicking an object downloads it or opens it (pre-signed when
// authenticated, public URL when anonymous).

import { state, navigateTo } from '../store.js';
import {
    awsState, object2hrefvirt, getSignedDownloadUrl, bytesToSize,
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
                this.download(row);
            }
        },
        async download(row) {
            if (awsState.isAnonymous()) {
                window.open(object2hrefvirt(state.view.bucket, row.key), '_blank', 'noopener,noreferrer');
                return;
            }
            try {
                const url = await getSignedDownloadUrl(state.view.bucket, row.key, 15);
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
            <th class="text-center" style="width:20px;">Select</th>
            <th>Object</th>
            <th>Folder</th>
            <th>Last Modified</th>
            <th>Timestamp</th>
            <th>Class</th>
            <th>Size</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.key" :class="{ selected: isSelected(row) }">
            <td class="text-center">
              <input type="checkbox" :checked="isSelected(row)" @change="toggleSelect(row)"/>
            </td>
            <td>
              <a href="#" @click.prevent="onRowClick(row)">{{ displayName(row) }}</a>
            </td>
            <td>{{ folderColumn(row) }}</td>
            <td>{{ fromNow(row.lastModified) }}</td>
            <td>{{ timestamp(row.lastModified) }}</td>
            <td>{{ storageText(row) }}</td>
            <td>{{ sizeText(row) }}</td>
          </tr>
          <tr v-if="!rows.length && !view.loading">
            <td colspan="7" class="text-center text-muted">No objects</td>
          </tr>
        </tbody>
      </table>
    </div>
    `,
};
