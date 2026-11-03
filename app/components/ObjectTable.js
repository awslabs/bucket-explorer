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

// Extension -> Font Awesome icon for the Name column. Anything not listed
// gets the generic file icon.
const FILE_ICONS = Object.freeze({
    png: 'fa-file-image', jpg: 'fa-file-image', jpeg: 'fa-file-image', gif: 'fa-file-image',
    webp: 'fa-file-image', svg: 'fa-file-image', bmp: 'fa-file-image', ico: 'fa-file-image',
    pdf: 'fa-file-pdf',
    zip: 'fa-file-zipper', gz: 'fa-file-zipper', tgz: 'fa-file-zipper', tar: 'fa-file-zipper',
    bz2: 'fa-file-zipper', xz: 'fa-file-zipper', '7z': 'fa-file-zipper', rar: 'fa-file-zipper',
    txt: 'fa-file-lines', md: 'fa-file-lines', log: 'fa-file-lines', rtf: 'fa-file-lines',
    csv: 'fa-file-csv', xls: 'fa-file-excel', xlsx: 'fa-file-excel',
    doc: 'fa-file-word', docx: 'fa-file-word', ppt: 'fa-file-powerpoint', pptx: 'fa-file-powerpoint',
    mp4: 'fa-file-video', mov: 'fa-file-video', mkv: 'fa-file-video', webm: 'fa-file-video', avi: 'fa-file-video',
    mp3: 'fa-file-audio', wav: 'fa-file-audio', flac: 'fa-file-audio', ogg: 'fa-file-audio', m4a: 'fa-file-audio',
    js: 'fa-file-code', mjs: 'fa-file-code', ts: 'fa-file-code', py: 'fa-file-code', java: 'fa-file-code',
    go: 'fa-file-code', rs: 'fa-file-code', sh: 'fa-file-code', json: 'fa-file-code', yaml: 'fa-file-code',
    yml: 'fa-file-code', xml: 'fa-file-code', html: 'fa-file-code', css: 'fa-file-code', sql: 'fa-file-code',
});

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
        // Font Awesome class for the row's leading icon: folders get a folder,
        // objects an icon picked from the key's last extension. Purely
        // presentational -- the open path still pins the Content-Type itself.
        iconFor(row) {
            if (row.isFolder) return 'fa-folder be-icon-folder';
            const m = /\.([a-z0-9]+)$/i.exec(row.key);
            const ext = m ? m[1].toLowerCase() : '';
            return FILE_ICONS[ext] || 'fa-file';
        },
    },
    template: `
    <div class="be-explorer">
      <div class="be-pathbar">
        <nav aria-label="Current location">
          <ol id="breadcrumb" class="breadcrumb be-breadcrumb">
            <li v-for="(c, i) in breadcrumbs" :key="i" class="breadcrumb-item" :class="{ active: i === breadcrumbs.length - 1 }">
              <a v-if="i !== breadcrumbs.length - 1" href="#" @click.prevent="crumbClick(c)">
                <i v-if="i === 0" class="fa fa-database" aria-hidden="true"></i>{{ c.label }}
              </a>
              <span v-else><i v-if="i === 0" class="fa fa-database" aria-hidden="true"></i>{{ c.label }}</span>
            </li>
          </ol>
        </nav>
        <div class="be-pathbar-tools">
          <span v-if="view.loading" class="be-loading" role="status">
            <i class="fa fa-circle-notch fa-spin" aria-hidden="true"></i>Loading
          </span>
          <div class="form-check form-switch be-switch">
            <input class="form-check-input" type="checkbox" role="switch" id="hide-folders" v-model="hideFolders"/>
            <label class="form-check-label" for="hide-folders">Hide folders</label>
          </div>
          <span class="be-pill be-pill-neutral" title="Object count"
                v-text="view.selected.length ? (view.selected.length + ' of ' + view.objectCount + ' selected') : (view.objectCount + ' objects')"></span>
        </div>
      </div>

      <div v-if="view.error" class="alert alert-danger be-alert" role="alert">
        <i class="fa fa-exclamation-circle" aria-hidden="true"></i>&nbsp;Error: {{ view.error.message || view.error.code || view.error }}
      </div>

      <div class="be-table-wrap">
        <table class="table table-hover align-middle be-table">
          <thead>
            <tr>
              <th class="col-fixed be-col-select"><span class="visually-hidden">Select</span></th>
              <th class="col-key">Name</th>
              <th class="col-fixed">Folder</th>
              <th class="col-fixed">Last modified</th>
              <th class="col-fixed">Timestamp</th>
              <th class="col-fixed">Class</th>
              <th class="col-fixed text-end">Size</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in rows" :key="row.key" :class="{ selected: isSelected(row), 'be-row-folder': row.isFolder }">
              <td class="col-fixed be-col-select">
                <input type="checkbox" class="form-check-input" :checked="isSelected(row)" @change="toggleSelect(row)"
                       :aria-label="'Select ' + displayName(row)"/>
              </td>
              <td class="col-key">
                <a href="#" class="be-name" @click.prevent="onRowClick(row)">
                  <i class="fa be-file-icon" :class="iconFor(row)" aria-hidden="true"></i><span>{{ displayName(row) }}</span>
                </a>
              </td>
              <td class="col-fixed be-muted">{{ folderColumn(row) }}</td>
              <td class="col-fixed">{{ fromNow(row.lastModified) }}</td>
              <td class="col-fixed be-muted be-mono">{{ timestamp(row.lastModified) }}</td>
              <td class="col-fixed be-muted">{{ storageText(row) }}</td>
              <td class="col-fixed text-end be-mono">{{ sizeText(row) }}</td>
            </tr>
            <tr v-if="!rows.length && !view.loading" class="be-empty-row">
              <td colspan="7">
                <div class="be-empty">
                  <i class="fa fa-inbox" aria-hidden="true"></i>
                  <div class="be-empty-title">{{ hideFolders && view.objectCount ? 'Only folders here' : 'Nothing here yet' }}</div>
                  <div class="be-empty-text">Drop files anywhere on the page, or use the upload buttons in the top bar.</div>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
    `,
};
