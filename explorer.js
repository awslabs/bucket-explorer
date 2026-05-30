// Copyright 2018 Amazon.com, Inc. or its affiliates. All Rights Reserved.
//
// Licensed under the Apache License, Version 2.0 (the "License").
//
// You may not use this file except in compliance with the License. A copy
// of the License is located at
//
// http://aws.amazon.com/apache2.0/
//
// or in the "license" file accompanying this file. This file is distributed
// on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND,
// either express or implied. See the License for the specific language governing
// permissions and limitations under the License.

const s3ExplorerColumns = {
    check: 0, object: 1, folder: 2, date: 3, timestamp: 4, storageclass: 5, size: 6,
};

// Cache frequently-used selectors and data table
const $tb = $('#s3objects-table');
const $bc = $('#breadcrumb');
const $bl = $('#bucket-loader');

// Map S3 storage types to text
const mapStorage = {
    STANDARD: 'Standard',
    STANDARD_IA: 'Standard IA',
    ONEZONE_IA: 'One Zone-IA',
    REDUCED_REDUNDANCY: 'Reduced Redundancy',
    GLACIER: 'Glacier',
    INTELLIGENT_TIERING: 'Intelligent Tiering',
    DEEP_ARCHIVE: 'Deep Archive',
};

// Debug utility to complement console.log
const DEBUG = (() => {
    const timestamp = () => {};
    timestamp.toString = () => `[DEBUG ${moment().format()}]`;

    return {
        log: console.log.bind(console, '%s', timestamp),
    };
})();

// Utility to convert bytes to readable text e.g. "2 KB" or "5 MB"
function bytesToSize(bytes) {
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    if (bytes === 0) return '0 Bytes';
    const ii = parseInt(Math.floor(Math.log(bytes) / Math.log(1024)), 10);
    return `${Math.round(bytes / (1024 ** ii), 2)} ${sizes[ii]}`;
}

// Escape strings of HTML
function htmlEscape(str) {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/\//g, '&#x2F;')
        .replace(/`/g, '&#x60;')
        .replace(/=/g, '&#x3D;');
}

// Convert cars/vw/golf.png to golf.png
function fullpath2filename(path, escape = false) {
    const rc = path.replace(/^.*[\\/]/, '');
    return escape ? htmlEscape(rc) : rc;
}

// Convert cars/vw/golf.png to cars/vw/
function fullpath2pathname(path, escape = false) {
    const index = path.lastIndexOf('/');
    const rc = (index === -1) ? '/' : path.substring(0, index + 1);
    return escape ? htmlEscape(rc) : rc;
}

// Convert cars/vw/ to vw/
function prefix2folder(prefix, escape = false) {
    const parts = prefix.split('/');
    const rc = `${parts[parts.length - 2]}/`;
    return escape ? htmlEscape(rc) : rc;
}

// Convert cars/vw/sedans/ to cars/vw/
function prefix2parentfolder(prefix, escape = false) {
    const parts = prefix.split('/');
    parts.splice(parts.length - 2, 1);
    const rc = parts.join('/');
    return escape ? htmlEscape(rc) : rc;
}

// Convert cars/vw/golf.png to  cars/.../golf.png
const pathLimit = 80; // Max allowed path length
const pathHellip = String.fromCharCode(8230); // '&hellip;' char
function path2short(path, escape = false) {
    if (path.length < pathLimit) return escape ? htmlEscape(path) : path;

    const soft = `${prefix2parentfolder(fullpath2pathname(path)) + pathHellip}/${fullpath2filename(path)}`;
    if (soft.length < pathLimit && soft.length > 2) return escape ? htmlEscape(soft) : soft;

    const hard = `${path.substring(0, path.indexOf('/') + 1) + pathHellip}/${fullpath2filename(path)}`;
    const rc = hard.length < pathLimit ? hard : path.substring(0, pathLimit) + pathHellip;
    return escape ? htmlEscape(rc) : rc;
}

// Virtual-hosted-style URL, ex: https://mybucket1.s3.amazonaws.com/index.html
function object2hrefvirt(bucket, key, escape = false) {
    const enckey = key.split('/').map(x => encodeURIComponent(x)).join('/');
    const rc = `${document.location.protocol}//${bucket}.s3.amazonaws.com/${enckey}`;
    return escape ? htmlEscape(rc) : rc;
}

// Path-style URLs, ex: https://s3.amazonaws.com/mybucket1/index.html
// eslint-disable-next-line no-unused-vars
function object2hrefpath(bucket, key, escape = false) {
    const enckey = key.split('/').map(x => encodeURIComponent(x)).join('/');
    const rc = `${document.location.protocol}//s3.amazonaws.com/${bucket}/${enckey}`;
    return escape ? htmlEscape(rc) : rc;
}

function isfolder(path) {
    return path.endsWith('/');
}

function stripLeadTrailSlash(s) {
    return s.replace(/^\/+/g, '').replace(/\/+$/g, '');
}

//
// AWS SDK v3 adapters.
//
// The old code used AWS SDK v2: callbacks, a global AWS.config, s3.upload,
// s3.getSignedUrl, makeUnauthenticatedRequest, and so on. v3 doesn't have
// any of those. Each client has its own config and you call operations as
// client.send(new XCommand(...)) which returns a Promise.
//
// Instead of rewriting every controller, we keep the old calls and
// add a small `awsState` wrapper that owns the current region + credentials
// and hands out fresh S3/IAM/STS clients when necessary.
//
const { S3, IAM, STS, LibStorage, S3Presigner } = window.AwsSdk;

const awsState = (() => {
    let region = 'us-east-1';
    let credentials = null; // null => anonymous
    let systemClockOffset = 0;

    // v3 has no makeUnauthenticatedRequest. To talk to public buckets without
    // signing, we feed the client a placeholder credential (so the signer is
    // satisfied) and add a finalize-step middleware that strips the
    // Authorization header before the request is sent.
    const ANON_CRED = { accessKeyId: 'anonymous', secretAccessKey: 'anonymous' };

    function buildClientConfig() {
        const cfg = { region: region || 'us-east-1', systemClockOffset };
        if (credentials && credentials.accessKeyId) {
            cfg.credentials = credentials;
        } else {
            cfg.credentials = ANON_CRED;
            cfg._anonymous = true;
        }
        return cfg;
    }

    function attachAnonMiddleware(client) {
        client.middlewareStack.add(
            (next) => async (args) => {
                if (args.request && args.request.headers) {
                    delete args.request.headers.authorization;
                    delete args.request.headers.Authorization;
                }
                return next(args);
            },
            { step: 'finalizeRequest', name: 'stripAuthHeader' },
        );
    }

    return {
        update({ region: newRegion, credentials: newCredentials }) {
            if (newRegion !== undefined) region = newRegion || 'us-east-1';
            if (newCredentials !== undefined) {
                credentials = (newCredentials && newCredentials.accessKeyId)
                    ? newCredentials
                    : null;
            }
        },
        setSystemClockOffset(offset) { systemClockOffset = offset; },
        getSystemClockOffset() { return systemClockOffset; },
        getRegion() { return region; },
        isAnonymous() { return credentials === null; },
        getCredentials() { return credentials; },

        s3() {
            const cfg = buildClientConfig();
            const anonymous = cfg._anonymous;
            delete cfg._anonymous;
            const client = new S3.S3Client(cfg);
            if (anonymous) attachAnonMiddleware(client);
            return client;
        },
        iam() {
            const cfg = buildClientConfig();
            delete cfg._anonymous;
            return new IAM.IAMClient(cfg);
        },
        sts() {
            const cfg = buildClientConfig();
            delete cfg._anonymous;
            return new STS.STSClient(cfg);
        },
    };
})();

// v2 returned errors with .code / .statusCode / .retryable. v3 uses .name and
// $metadata.httpStatusCode. Normalize to a v2-shaped object so the existing
// error checks throughout this file keep working.
function normalizeAwsError(err) {
    if (!err) return err;
    if (!err.code && err.name) err.code = err.name;
    if (!err.statusCode && err.$metadata) err.statusCode = err.$metadata.httpStatusCode;
    return err;
}

// "Bridge" a v3 send() promise back into v2's (err, data) callback shape so we
// can leave the v2-style call sites mostly intact further in the code.
function sendCb(client, command, cb) {
    client.send(command).then(
        (data) => cb(null, data),
        (err) => cb(normalizeAwsError(err), null),
    );
    return command;
}

//
// Shared service that all controllers can use
//
function SharedService($rootScope) {
    DEBUG.log('SharedService init');

    const shared = {
        settings: null, viewprefix: null, skew: true,
    };

    shared.getSettings = () => this.settings;

    shared.addFiles = (files) => { this.added_files = files; };

    shared.getAddedFiles = () => this.added_files;

    shared.hasAddedFiles = () => Object.prototype.hasOwnProperty.call(this, 'added_files');

    shared.resetAddedFiles = () => { delete this.added_files; };

    shared.changeSettings = (settings) => {
        DEBUG.log('SharedService::changeSettings');
        DEBUG.log('SharedService::changeSettings settings', settings);

        this.settings = settings;
        this.viewprefix = null;
        $.fn.dataTableExt.afnFiltering.length = 0;

        awsState.update({ region: settings.region, credentials: settings.cred });

        if (this.skew) {
            this.correctClockSkew(settings.bucket);
            this.skew = false;
        }

        if (settings.mfa.use === 'yes') {
            const iam = awsState.iam();
            DEBUG.log('listMFADevices');

            sendCb(iam, new IAM.ListMFADevicesCommand({}), (err1, data1) => {
                if (err1) {
                    DEBUG.log('listMFADevices error:', err1);
                } else {
                    const sts = awsState.sts();
                    DEBUG.log('listMFADevices data:', data1);

                    const params = {
                        DurationSeconds: 3600,
                        SerialNumber: data1.MFADevices[0].SerialNumber,
                        TokenCode: settings.mfa.code,
                    };

                    DEBUG.log('getSessionToken params:', params);
                    sendCb(sts, new STS.GetSessionTokenCommand(params), (err2, data2) => {
                        if (err2) {
                            DEBUG.log('getSessionToken error:', err2);
                        } else {
                            DEBUG.log('getSessionToken data:', data2);
                            this.settings.stscred = {
                                accessKeyId: data2.Credentials.AccessKeyId,
                                secretAccessKey: data2.Credentials.SecretAccessKey,
                                sessionToken: data2.Credentials.SessionToken,
                            };
                            awsState.update({ credentials: this.settings.stscred });
                            $rootScope.$broadcast('broadcastChangeSettings', { settings: this.settings });
                        }
                    });
                }
            });
        } else {
            $rootScope.$broadcast('broadcastChangeSettings', { settings });
        }
    };

    // Used by the OIDC "Sign out" button in SettingsController.
    //
    // Wipe all session state: clear credentials in awsState, drop the active
    // bucket and prefix, and broadcast a sign-out so listeners can clear the
    // table.
    //
    // The Settings modal/popup is re-opened and user is back to
    // an unauthenticated starting state.
    //
    // It seems there is a problem with 'this.skew' here. Pre-existing code
    // in this service uses `this.X` inside arrow functions, which binds to
    // the enclosing scope, not to `shared`.
    // From current understanding `this.skew` has been unreachable from outside
    // this function -- the clock-skew correction in changeSettings has never
    // actually run for that reason.
    // Resetting `this.skew = true` here is causing problems and causes
    // `this.correctClockSkew is not a function` on the next sign-in.
    //
    // This will be dealt with at later stage

    shared.signOut = () => {
        DEBUG.log('SharedService::signOut');
        awsState.update({ region: 'us-east-1', credentials: null });
        this.settings = null;
        this.viewprefix = null;
        $.fn.dataTableExt.afnFiltering.length = 0;
        $rootScope.$broadcast('broadcastSignOut');
        $('#SettingsModal').modal({ keyboard: true, backdrop: 'static' });
    };

    shared.changeViewPrefix = (prefix) => {
        DEBUG.log('SharedService::changeViewPrefix');

        if (this.settings.delimiter) {
            // Folder-level view
            this.settings.prefix = prefix;
            this.viewprefix = null;
            $.fn.dataTableExt.afnFiltering.length = 0;
            $rootScope.$broadcast('broadcastChangePrefix', { prefix });
        } else {
            // Bucket-level view
            this.viewprefix = prefix;
            $rootScope.$broadcast('broadcastChangePrefix', { viewprefix: prefix });
        }
    };

    shared.getViewPrefix = () => this.viewprefix || this.settings.prefix;

    shared.viewRefresh = () => $rootScope.$broadcast('broadcastViewRefresh');

    shared.trashObjects = (bucket, keys) => $rootScope.$broadcast('broadcastTrashObjects', { bucket, keys });

    shared.addFolder = (_bucket, _folder) => $rootScope.$broadcast('broadcastViewRefresh');

    // We use pre-signed URLs so that the user can securely download
    // objects. For security reasons, we make these URLs time-limited and in
    // order to do that we need the client's clock to be in sync with the AWS
    // S3 endpoint otherwise we might create URLs that are immediately invalid,
    // for example if the client's browser time is 55 minutes behind S3's time.
    shared.correctClockSkew = (Bucket) => {
        const s3 = awsState.s3();
        DEBUG.log('Invoke headBucket:', Bucket);

        // v3 doesn't expose response headers via a callback parameter the way
        // v2 did, so we drop in a small middleware that captures the raw
        // response Date header for this single call.
        let dateHeader;
        s3.middlewareStack.add(
            (next) => async (args) => {
                const result = await next(args);
                const headers = result && result.response && result.response.headers;
                if (headers) {
                    dateHeader = headers.date || headers.Date;
                }
                return result;
            },
            { step: 'deserialize', name: 'captureDateHeader' },
        );

        s3.send(new S3.HeadBucketCommand({ Bucket })).then((data) => {
            DEBUG.log('headBucket data:', JSON.stringify(data));
            DEBUG.log('headBucket date header:', dateHeader);
            if (dateHeader) {
                const date = Date.parse(dateHeader);
                DEBUG.log('headers date:', date);
                const offset = new Date() - date;
                awsState.setSystemClockOffset(offset);
                DEBUG.log('clock offset:', offset);
                // Can now safely generate presigned urls
            }
        }).catch((err) => {
            DEBUG.log('headBucket error:', normalizeAwsError(err));
        });
    };

    // Common error handling is done here in the shared service.
    shared.showError = (params, err) => {
        DEBUG.log(err);
        const { message, code } = err;
        const errors = Object.entries(err).map(([key, value]) => ({ key, value }));
        const args = {
            params, message, code, errors,
        };
        $rootScope.$broadcast('broadcastError', args);
    };

    return shared;
}

//
// ViewController: code associated with the main S3 Explorer table that shows
// the contents of the current bucket/folder and allows the user to downloads
// files, delete files, and do various other S3 functions.
//
// eslint-disable-next-line no-shadow
function ViewController($scope, SharedService) {
    DEBUG.log('ViewController init');
    window.viewScope = $scope; // for debugging
    $scope.view = {
        bucket: null, prefix: null, settings: null, objectCount: 0, keys_selected: [],
    };
    $scope.stop = false;

    // Delegated event handler for S3 object/folder clicks. This is delegated
    // because the object/folder rows are added dynamically and we do not want
    // to have to assign click handlers to each and every row.
    $tb.on('click', 'a', (e) => {
        const { currentTarget: target } = e;
        e.preventDefault();
        DEBUG.log('target href:', target.href);
        DEBUG.log('target dataset:', JSON.stringify(target.dataset));

        if (target.dataset.s3 === 'folder') {
            // User has clicked on a folder so navigate into that folder
            SharedService.changeViewPrefix(target.dataset.s3key);
        } else if ($scope.view.settings.auth === 'anon') {
            // Unauthenticated user has clicked on an object so download it
            // in new window/tab
            window.open(target.href, '_blank', 'noopener,noreferrer');
        } else {
            // Authenticated user has clicked on an object so create pre-signed
            // URL and download it in new window/tab
            const s3 = awsState.s3();
            const params = {
                Bucket: $scope.view.settings.bucket, Key: target.dataset.s3key,
            };
            DEBUG.log('params:', params);
            S3Presigner.getSignedUrl(s3, new S3.GetObjectCommand(params), { expiresIn: 15 })
                .then((url) => {
                    DEBUG.log('url:', url);
                    window.open(url, '_blank', 'noopener,noreferrer');
                })
                .catch((err) => {
                    const ne = normalizeAwsError(err);
                    DEBUG.log('err:', ne);
                    SharedService.showError(params, ne);
                });
        }
        return false;
    });

    // Delegated event handler for breadcrumb clicks.
    $bc.on('click', 'a', (e) => {
        DEBUG.log('breadcrumb li click');
        e.preventDefault();
        const { currentTarget: target } = e;
        DEBUG.log('target dataset:', JSON.stringify(target.dataset));
        SharedService.changeViewPrefix(target.dataset.prefix);
        return false;
    });

    $scope.$on('broadcastChangeSettings', (e, args) => {
        DEBUG.log('ViewController', 'broadcast change settings:', args.settings);
        $scope.view.objectCount = 0;
        $scope.view.settings = args.settings;
        $scope.refresh();
    });

    $scope.$on('broadcastChangePrefix', (e, args) => {
        DEBUG.log('ViewController', 'broadcast change prefix args:', args);
        $scope.$apply(() => {
            // Create breadcrumbs from current path (S3 bucket plus folder hierarchy)
            $scope.folder2breadcrumbs($scope.view.settings.bucket, args.viewprefix || args.prefix);

            if (args.viewprefix !== undefined && args.viewprefix !== null) {
                // In bucket-level view we already have the data so we just need to
                // filter it on prefix.
                $.fn.dataTableExt.afnFiltering.length = 0;

                $.fn.dataTableExt.afnFiltering.push(
                    // Filter function returns true to include item in view
                    (_o, d, _i) => d[1] !== args.viewprefix && d[1].startsWith(args.viewprefix),
                );

                // Re-draw the table
                $tb.DataTable().draw();
            } else {
                // In folder-level view, we actually need to query the data for the
                // the newly-selected folder.
                $.fn.dataTableExt.afnFiltering.length = 0;
                $scope.view.settings.prefix = args.prefix;
                $scope.refresh();
            }
        });
    });

    $scope.$on('broadcastViewRefresh', () => {
        DEBUG.log('ViewController', 'broadcast view refresh');
        $scope.$apply(() => {
            $scope.refresh();
        });
    });

    $scope.$on('broadcastSignOut', () => {
        DEBUG.log('ViewController', 'broadcast sign out');
        // Already inside Angular's digest because the broadcast originates
        // from a synchronous click handler; no $apply here.
        $scope.view = {
            bucket: null, prefix: null, settings: null, objectCount: 0, keys_selected: [],
        };
        $tb.DataTable().clear().draw();
        $('#breadcrumb li').remove();
    });

    $scope.renderObject = (data, _type, full) => {
        // DEBUG.log('renderObject:', JSON.stringify(full));
        const hrefv = object2hrefvirt($scope.view.settings.bucket, data);

        function buildAnchor(s3key, href, text, download) {
            const a = $('<a>');
            a.attr({ 'data-s3key': s3key });
            a.attr({ href });
            if (download) {
                a.attr({ 'data-s3': 'object' });
                a.attr({ download });
            } else {
                a.attr({ 'data-s3': 'folder' });
            }
            a.text(text);
            return a.prop('outerHTML');
        }

        function render(d, href, text, download) {
            if (download) {
                return buildAnchor(d, href, text, download);
            }

            return buildAnchor(d, href, text);
        }

        if (full.CommonPrefix) {
            if ($scope.view.settings.prefix) {
                return render(data, hrefv, prefix2folder(data));
            }

            return render(data, hrefv, data);
        }

        return render(data, hrefv, fullpath2filename(data), fullpath2filename(data));
    };

    $scope.renderFolder = (data, _type, full) => (full.CommonPrefix ? '' : fullpath2pathname(data, true));

    $scope.progresscb = (objects, folders) => {
        DEBUG.log('ViewController', 'Progress cb objects:', objects);
        DEBUG.log('ViewController', 'Progress cb folders:', folders);
        $scope.$apply(() => {
            $scope.view.objectCount += objects + folders;
        });
    };

    $scope.refresh = () => {
        DEBUG.log('refresh');
        if ($scope.running()) {
            DEBUG.log('running, stop');
            $scope.listobjectsstop();
        } else {
            DEBUG.log('refresh', $scope.view.settings);
            $scope.view.objectCount = 0;
            $scope.folder2breadcrumbs(
                $scope.view.settings.bucket,
                SharedService.getViewPrefix(),
            );
            $scope.listobjects(
                $scope.view.settings.bucket,
                $scope.view.settings.prefix,
                $scope.view.settings.delimiter,
            );
        }
    };

    $scope.upload = () => {
        DEBUG.log('Add files');
        $('#addedFiles').trigger('click');
    };

    $scope.trash = () => {
        DEBUG.log('Trash:', $scope.view.keys_selected);
        if ($scope.view.keys_selected.length > 0) {
            SharedService.trashObjects($scope.view.settings.bucket, $scope.view.keys_selected);
        }
    };

    $scope.running = () => $bl.hasClass('fa-spin');

    $scope.folder2breadcrumbs = (bucket, prefix) => {
        DEBUG.log('Breadcrumbs bucket:', bucket);
        DEBUG.log('Breadcrumbs prefix:', prefix);

        // Empty the current breadcrumb list
        $('#breadcrumb li').remove();

        // This array will contain the needed prefixes for each folder level.
        const prefixes = [''];
        let buildprefix = '';

        if (prefix) {
            prefixes.push(...prefix.replace(/\/$/g, '').split('/'));
        }

        // Add bucket followed by prefix segments to make breadcrumbs
        for (let ii = 0; ii < prefixes.length; ii++) {
            let li;

            // Bucket
            if (ii === 0) {
                const a1 = $('<a>').attr('href', '#').text(bucket);
                li = $('<li>').append(a1);
            // Followed by n - 1 intermediate folders
            } else if (ii < prefixes.length - 1) {
                const a2 = $('<a>').attr('href', '#').text(prefixes[ii]);
                li = $('<li>').append(a2);
            // Followed by current folder
            } else {
                li = $('<li>').text(prefixes[ii]);
            }

            // Accumulate prefix
            if (ii) {
                buildprefix = `${buildprefix}${prefixes[ii]}/`;
            }

            // Save prefix & bucket data for later click handler
            li.children('a').attr('data-prefix', buildprefix).attr('data-bucket', bucket);

            // Add to breadcrumbs
            $bc.append(li);
        }

        // Make last breadcrumb active
        $('#breadcrumb li:last').addClass('active');
    };

    $scope.listobjectsstop = (stop) => {
        DEBUG.log('ViewController', 'listobjectsstop:', stop || true);
        $scope.stop = stop || true;
    };

    // This is the listObjects callback
    $scope.listobjectscb = (err, data) => {
        DEBUG.log('Enter listobjectscb');
        if (err) {
            DEBUG.log('Error:', JSON.stringify(err));
            DEBUG.log('Error:', err.stack);
            $bl.removeClass('fa-spin');
            const params = { bucket: $scope.view.bucket, prefix: $scope.view.prefix };
            SharedService.showError(params, err);
        } else {
            let marker;

            // Store marker before filtering data. Note that Marker is the
            // previous request marker, not the marker to use on the next call
            // to listObject. For the one to use on the next invocation you
            // need to use NextMarker or retrieve the key of the last item.
            if (data.IsTruncated) {
                if (data.NextMarker) {
                    marker = data.NextMarker;
                } else if (data.Contents.length > 0) {
                    marker = data.Contents[data.Contents.length - 1].Key;
                }
            }

            const count = { objects: 0, folders: 0 };

            // NOTE: folders are returned in CommonPrefixes if delimiter is
            // supplied on the listObjects call and in Contents if delimiter
            // is not supplied on the listObjects call, so we may need to
            // source our DataTable folders from Contents or CommonPrefixes.
            // DEBUG.log("Contents", data.Contents);
            $.each(data.Contents, (index, value) => {
                if (value.Key === data.Prefix) {
                    // ignore this folder
                } else if (isfolder(value.Key)) {
                    $tb.DataTable().row.add({
                        CommonPrefix: true, Key: value.Key, StorageClass: null,
                    });
                    count.folders++;
                } else {
                    $tb.DataTable().row.add(value);
                    count.objects++;
                }
            });

            // Add folders to the datatable. Note that folder entries in the
            // DataTable will have different content to object entries and the
            // folders can be identified by CommonPrefix=true.
            // DEBUG.log("CommonPrefixes:", data.CommonPrefixes);
            $.each(data.CommonPrefixes, (index, value) => {
                $tb.DataTable().rows.add([
                    { CommonPrefix: true, Key: value.Prefix, StorageClass: null },
                ]);
                count.objects++;
            });

            // Re-draw the table
            $tb.DataTable().draw();

            // Make progress callback to report objects read so far
            $scope.progresscb(count.objects, count.folders);

            const params = {
                Bucket: data.Name, Prefix: data.Prefix, Delimiter: data.Delimiter, Marker: marker,
            };

            if ($scope.stop) {
                DEBUG.log('Bucket', data.Name, 'stopped');
                $bl.removeClass('fa-spin');
            } else if (data.IsTruncated) {
                DEBUG.log('Bucket', data.Name, 'truncated');
                const s3 = awsState.s3();
                DEBUG.log('Make S3 listObjects call (auth=', !awsState.isAnonymous(), ')');
                sendCb(s3, new S3.ListObjectsCommand(params), $scope.listobjectscb);
            } else {
                DEBUG.log('Bucket', data.Name, 'listing complete');
                $bl.removeClass('fa-spin');
            }
        }
    };

    // Start the spinner, clear the table, make an S3 listObjects request
    $scope.listobjects = (Bucket, Prefix, Delimiter, Marker) => {
        DEBUG.log('Enter listobjects');

        // If this is the initial listObjects
        if (!Marker) {
            // Checked on each event cycle to stop list prematurely
            $scope.stop = false;

            // Start spinner and clear table
            $scope.view.keys_selected = [];
            $bl.addClass('fa-spin');
            $tb.DataTable().clear();
            $tb.DataTable().column(s3ExplorerColumns.folder).visible(!Delimiter);
        }

        const s3 = awsState.s3();
        const params = {
            Bucket, Prefix, Delimiter, Marker,
        };

        DEBUG.log('Make S3 listObjects call (auth=', !awsState.isAnonymous(), '), params:', params);
        sendCb(s3, new S3.ListObjectsCommand(params), $scope.listobjectscb);
    };

    this.isfolder = path => path.endsWith('/');

    // Individual render functions so that we can control how column data appears
    this.renderSelect = (data, type, _full) => {
        if (type === 'display') {
            return '<span class="text-center"><input type="checkbox"></span>';
        }

        return '';
    };

    this.renderObject = (data, type, full) => {
        if (type === 'display') {
            return $scope.renderObject(data, type, full);
        }

        return data;
    };

    this.renderFolder = (data, type, full) => $scope.renderFolder(data, type, full);

    this.renderLastModified = (data, _type, _full) => {
        if (data) {
            return moment.min(moment(data), moment()).fromNow();
        }

        return '';
    };

    this.renderTimestamp = (data, _type, _full) => {
        if (data) {
            return moment(data).local().format('YYYY-MM-DD HH:mm:ss');
        }

        return '';
    };

    this.renderStorageClass = (data, _type, _full) => {
        if (data) {
            return mapStorage[data];
        }

        return '';
    };

    // Object sizes are displayed in nicer format e.g. 1.2 MB but are otherwise
    // handled as simple number of bytes e.g. for sorting purposes
    this.dataSize = (source, type, _val) => {
        if (source.Size != null) {
            return (type === 'display') ? bytesToSize(source.Size) : source.Size;
        }

        return '';
    };

    // Initial DataTable settings (must only do this one time)
    $tb.DataTable({
        iDisplayLength: 25,
        order: [[2, 'asc'], [1, 'asc']],
        aoColumnDefs: [
            {
                aTargets: [0], mData: null, mRender: this.renderSelect, sClass: 'text-center', sWidth: '20px', bSortable: false,
            },
            {
                aTargets: [1], mData: 'Key', mRender: this.renderObject, sType: 'key',
            },
            {
                aTargets: [2], mData: 'Key', mRender: this.renderFolder,
            },
            {
                aTargets: [3], mData: 'LastModified', mRender: this.renderLastModified,
            },
            {
                aTargets: [4], mData: 'LastModified', mRender: this.renderTimestamp,
            },
            {
                aTargets: [5], mData: 'StorageClass', mRender: this.renderStorageClass,
            },
            {
                aTargets: [6], mData: this.dataSize,
            },
        ],
    });

    // Custom ascending sort for Key column so folders appear before objects
    $.fn.dataTableExt.oSort['key-asc'] = (a, b) => {
        const x = (isfolder(a) ? `0-${a}` : `1-${a}`).toLowerCase();
        const y = (isfolder(b) ? `0-${b}` : `1-${b}`).toLowerCase();
        if (x < y) return -1;
        if (x > y) return 1;
        return 0;
    };

    // Custom descending sort for Key column so folders appear before objects
    $.fn.dataTableExt.oSort['key-desc'] = (a, b) => {
        const x = (isfolder(a) ? `1-${a}` : `0-${a}`).toLowerCase();
        const y = (isfolder(b) ? `1-${b}` : `0-${b}`).toLowerCase();
        if (x < y) return 1;
        if (x > y) return -1;
        return 0;
    };

    // Handle click on selection checkbox
    $('#s3objects-table tbody').on('click', 'input[type="checkbox"]', (e1) => {
        const checkbox = e1.currentTarget;
        const $row = $(checkbox).closest('tr');
        const data = $tb.DataTable().row($row).data();
        let index = -1;

        // Prevent click event from propagating to parent
        e1.stopPropagation();

        // Find matching key in currently checked rows
        index = $scope.view.keys_selected.findIndex(e2 => e2.Key === data.Key);

        // Remove or add checked row as appropriate
        if (checkbox.checked && index === -1) {
            $scope.view.keys_selected.push(data);
        } else if (!checkbox.checked && index !== -1) {
            $scope.view.keys_selected.splice(index, 1);
        }

        $scope.$apply(() => {
            // Doing this to force Angular to update models
            DEBUG.log('Selected rows:', $scope.view.keys_selected);
        });

        if (checkbox.checked) {
            $row.addClass('selected');
        } else {
            $row.removeClass('selected');
        }
    });

    // Handle click on table cells
    $('#s3objects-table tbody').on('click', 'td', (e) => {
        $(e.currentTarget).parent().find('input[type="checkbox"]').trigger('click');
    });
}

//
// AddFolderController: code associated with the add folder function.
//
// eslint-disable-next-line no-shadow
function AddFolderController($scope, SharedService) {
    DEBUG.log('AddFolderController init');
    $scope.add_folder = {
        settings: null, bucket: null, entered_folder: '', view_prefix: '/',
    };
    window.addFolderScope = $scope; // for debugging
    DEBUG.log('AddFolderController add_folder init', $scope.add_folder);

    $scope.$on('broadcastChangeSettings', (e, args) => {
        DEBUG.log('AddFolderController', 'broadcast change settings bucket:', args.settings.bucket);
        $scope.add_folder.settings = args.settings;
        $scope.add_folder.bucket = args.settings.bucket;
        $scope.add_folder.view_prefix = args.settings.prefix || '/';
        DEBUG.log('AddFolderController add_folder bcs', $scope.add_folder);
    });

    $scope.$on('broadcastChangePrefix', (e, args) => {
        DEBUG.log('AddFolderController', 'broadcast change prefix args:', args);
        $scope.add_folder.view_prefix = args.prefix || args.viewprefix || '/';
        DEBUG.log('AddFolderController add_folder bcp', $scope.add_folder);
    });

    $scope.addFolder = () => {
        DEBUG.log('Add folder');
        DEBUG.log('Current prefix:', $scope.add_folder.view_prefix);

        const ef = stripLeadTrailSlash($scope.add_folder.entered_folder);
        const vpef = $scope.add_folder.view_prefix + ef;
        const folder = `${stripLeadTrailSlash(vpef)}/`;
        DEBUG.log('Calculated folder:', folder);

        const s3 = awsState.s3();
        const params = { Bucket: $scope.add_folder.bucket, Key: folder };

        DEBUG.log('Invoke headObject:', params);

        // Test if an object with this key already exists
        sendCb(s3, new S3.HeadObjectCommand(params), (err1, _data1) => {
            if (err1 && (err1.code === 'NotFound' || err1.name === 'NotFound' || err1.statusCode === 404)) {
                DEBUG.log('Invoke putObject:', params);

                // Create a zero-sized object to simulate a folder
                sendCb(s3, new S3.PutObjectCommand(params), (err2, _data2) => {
                    if (err2) {
                        DEBUG.log('putObject error:', err2);
                        bootbox.alert(`Error creating folder: ${err2.message || err2.code}`);
                    } else {
                        SharedService.addFolder(params.Bucket, params.Key);
                        $('#AddFolderModal').modal('hide');
                        $scope.add_folder.entered_folder = '';
                    }
                });
            } else if (err1) {
                bootbox.alert(`Error checking existence of folder: ${err1.message || err1.code}`);
            } else {
                bootbox.alert(`Error: folder or object already exists at ${params.Key}`);
            }
        });
    };
}

//
// InfoController: code associated with the Info modal where the user can
// view bucket policies, CORS configuration and About text.
//
// Note: do not be tempted to correct the eslint no-unused-vars error
// with SharedService below. Doing so will break injection.
//
function InfoController($scope) {
    DEBUG.log('InfoController init');
    window.infoScope = $scope; // for debugging
    $scope.info = {
        cors: null, policy: null, bucket: null, settings: null,
    };

    $scope.$on('broadcastChangeSettings', (e, args) => {
        DEBUG.log('InfoController', 'broadcast change settings bucket:', args.settings.bucket);
        $scope.info.settings = args.settings;
        $scope.info.bucket = args.settings.bucket;
        $scope.getBucketCors(args.settings.bucket);
        $scope.getBucketPolicy(args.settings.bucket);
    });

    $scope.getBucketPolicy = (Bucket) => {
        const params = { Bucket };
        $scope.info.policy = null;
        DEBUG.log('call getBucketPolicy:', Bucket);

        sendCb(awsState.s3(), new S3.GetBucketPolicyCommand(params), (err, data) => {
            let text;
            if (err && (err.code === 'NoSuchBucketPolicy' || err.name === 'NoSuchBucketPolicy')) {
                DEBUG.log(err);
                text = 'No bucket policy.';
            } else if (err) {
                DEBUG.log(err);
                text = JSON.stringify(err);
            } else {
                DEBUG.log(data.Policy);
                $scope.info.policy = data.Policy;
                DEBUG.log('Info:', { ...$scope.info, settings: $scope.info.settings && { ...$scope.info.settings, cred: '[REDACTED]', stscred: '[REDACTED]' } });
                text = JSON.stringify(JSON.parse(data.Policy.trim()), null, 2);
            }
            $('#info-policy').text(text);
        });
    };

    $scope.getBucketCors = (Bucket) => {
        const params = { Bucket };
        $scope.info.cors = null;
        DEBUG.log('call getBucketCors:', Bucket);

        sendCb(awsState.s3(), new S3.GetBucketCorsCommand(params), (err, data) => {
            let text;
            if (err && (err.code === 'NoSuchCORSConfiguration' || err.name === 'NoSuchCORSConfiguration')) {
                DEBUG.log(err);
                text = 'This bucket has no CORS configuration.';
            } else if (err) {
                DEBUG.log(err);
                text = JSON.stringify(err);
            } else {
                DEBUG.log(data.CORSRules);
                [$scope.info.cors] = data.CORSRules;
                DEBUG.log('Info:', { ...$scope.info, settings: $scope.info.settings && { ...$scope.info.settings, cred: '[REDACTED]', stscred: '[REDACTED]' } });
                text = JSON.stringify(data.CORSRules, null, 2);
            }
            $('#info-cors').text(text);
        });
    };
}

//
// SettingsController: code associated with the Settings dialog where the
// user provides credentials and bucket information.
//
// eslint-disable-next-line no-shadow
function SettingsController($scope, SharedService) {
    DEBUG.log('SettingsController init');
    window.settingsScope = $scope; // for debugging

    // Initialized for an unauthenticated user exploring the current bucket
    // TODO: calculate current bucket and initialize below
    $scope.settings = {
        auth: 'anon', region: '', bucket: '', entered_bucket: '', selected_bucket: '', view: 'folder', delimiter: '/', prefix: '',
    };
    $scope.settings.mfa = { use: 'no', code: '' };
    $scope.settings.cred = { accessKeyId: '', secretAccessKey: '', sessionToken: '' };
    $scope.settings.stscred = null;

    // OIDC state. settings.oidcEnabled is what the modal checks to decide
    // whether to show the "Sign in with OIDC" option, and is
    // dependent on the presence of /config.json. The $scope.oidc bag holds the
    // transient state of the in-progress sign-in flow.
    $scope.settings.oidcEnabled = false;
    $scope.oidc = { busy: false, signedIn: false, error: null, expiresAt: null };

    let oidcConfig = null;
    fetch('config.json', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((cfg) => {
            if (!cfg || !cfg.idp || !cfg.aws) return;
            oidcConfig = cfg;
            $scope.$apply(() => {
                $scope.settings.oidcEnabled = true;
                // Pre-fill the Region dropdown so it doesn't open blank
                // even before the user signs in.
                if (cfg.aws.region && !$scope.settings.region) {
                    $scope.settings.region = cfg.aws.region;
                }
            });
            DEBUG.log('OIDC config loaded:', { idp: cfg.idp, aws: { region: cfg.aws.region, roleArn: cfg.aws.roleArn } });
        })
        .catch((err) => {
            DEBUG.log('OIDC config not loaded (this is fine if OIDC is not configured):', err.message);
        });

    $scope.signInWithAWS = async () => {
        if (!oidcConfig) {
            $scope.oidc.error = 'OIDC is not configured (config.json missing).';
            return;
        }
        // Synchronous reset: we're called from inside an ng-click digest,
        // so no $apply here.
        $scope.oidc = { busy: true, signedIn: false, error: null, expiresAt: null };

        try {
            // 1. PKCE + popup against the configured OIDC IdP.
            const tokens = await window.OidcClient.signInPopup({
                authorizeUrl: oidcConfig.idp.authorizeUrl,
                tokenUrl: oidcConfig.idp.tokenUrl,
                clientId: oidcConfig.idp.clientId,
                redirectUri: `${window.location.origin}${window.location.pathname.replace(/[^/]*$/, '')}callback.html`,
                scope: oidcConfig.idp.scope || 'openid',
            });

            // 2. Exchange the ID token for short-lived AWS credentials via STS.
            //    AssumeRoleWithWebIdentity is unsigned and CORS-friendly so it
            //    is safe to call directly from a browser.
            const stsClient = new STS.STSClient({ region: oidcConfig.aws.region });
            const sessionName = (tokens.idToken.claims.sub || `s3-explorer-${Date.now()}`).slice(0, 64);
            const out = await stsClient.send(new STS.AssumeRoleWithWebIdentityCommand({
                RoleArn: oidcConfig.aws.roleArn,
                RoleSessionName: sessionName,
                WebIdentityToken: tokens.idToken.raw,
                DurationSeconds: oidcConfig.aws.durationSeconds || 3600,
            }));

            // 3. Populate the modal credential fields. We piggyback on the
            //    existing 'temp' code path so the rest of the explorer
            //    (awsState wiring, list/upload/delete plumbing) is untouched.
            $scope.$apply(() => {
                $scope.settings.cred.accessKeyId = out.Credentials.AccessKeyId;
                $scope.settings.cred.secretAccessKey = out.Credentials.SecretAccessKey;
                $scope.settings.cred.sessionToken = out.Credentials.SessionToken;
                $scope.settings.region = oidcConfig.aws.region;
                $scope.oidc.signedIn = true;
                $scope.oidc.busy = false;
                $scope.oidc.expiresAt = out.Credentials.Expiration && out.Credentials.Expiration.toISOString
                    ? out.Credentials.Expiration.toISOString()
                    : String(out.Credentials.Expiration);
            });
            // Stash the raw ID token so a later "Sign out" can clear it from
            // memory. Tokens are deliberately *not* persisted anywhere.
            $scope.oidc._idToken = tokens.idToken.raw;
        } catch (err) {
            const ne = normalizeAwsError(err);
            DEBUG.log('signInWithAWS error:', ne);
            $scope.$apply(() => {
                $scope.oidc = { busy: false, signedIn: false, error: ne.message || String(ne), expiresAt: null };
            });
        }
    };

    $scope.signOut = () => {
        DEBUG.log('OIDC sign out');
        // Clear credentials and the active bucket selection so the user is
        // visibly signed out, but keep the user's region choice and the
        // remembered list of buckets so they don't have to retype next
        // time. SharedService.signOut wipes awsState, drops the active
        // bucket and prefix, clears the table, and re-opens this modal.
        $scope.settings.cred = { accessKeyId: '', secretAccessKey: '', sessionToken: '' };
        $scope.settings.auth = 'anon';
        $scope.settings.bucket = '';
        $scope.settings.entered_bucket = '';
        // If there are saved buckets, default-select the first one so the
        // dropdown lands on a real bucket rather than "Other ..." with no
        // text field visible (because bucketlistTouched is false). If the
        // user wants a different bucket they can switch to "Other ...".
        if ($scope.settings.buckets && $scope.settings.buckets.length > 0) {
            $scope.settings.selected_bucket = $scope.settings.buckets[0];
        } else {
            $scope.settings.selected_bucket = '';
        }
        $scope.settings.bucketlistTouched = false;
        $scope.oidc = { busy: false, signedIn: false, error: null, expiresAt: null };
        SharedService.signOut();
    };

    // Track when the user has interacted with the saved-buckets dropdown.
    // We only show the free-form bucket text field when the user has
    // explicitly chosen "Other ..." -- otherwise the modal would always
    // show two bucket fields side by side, which is confusing.
    $scope.onBucketSelectChange = () => {
        $scope.settings.bucketlistTouched = true;
        if ($scope.settings.selected_bucket !== '') {
            // User picked a saved bucket; clear any leftover free-form text.
            $scope.settings.entered_bucket = '';
        }
    };

    // TODO: at present the Settings dialog closes after credentials have been supplied
    // even if the subsequent AWS calls fail with networking or permissions errors. It
    // would be better for the Settings dialog to synchronously make the necessary API
    // calls and ensure they succeed before closing the modal dialog.
    $scope.update = () => {
        DEBUG.log('Settings updated');
        $('#SettingsModal').modal('hide');
        $scope.settings.bucket = $scope.settings.selected_bucket || $scope.settings.entered_bucket;

        // If manually entered bucket then add it to list of buckets for future
        if ($scope.settings.entered_bucket) {
            if (!$scope.settings.buckets) {
                $scope.settings.buckets = [];
            }
            if ($.inArray($scope.settings.entered_bucket, $scope.settings.buckets) === -1) {
                $scope.settings.buckets.push($scope.settings.entered_bucket);
                $scope.settings.buckets = $scope.settings.buckets.sort();
            }
        }

        // Sync the dropdown selection to the active bucket so reopening
        // Settings shows the current bucket as selected (rather than the
        // implicit "Other ..." default with an empty string value).
        $scope.settings.selected_bucket = $scope.settings.bucket;
        $scope.settings.entered_bucket = '';
        $scope.settings.bucketlistTouched = false;

        // If anonymous usage then create empty set of credentials
        if ($scope.settings.auth === 'anon') {
            $scope.settings.cred = { accessKeyId: null, secretAccessKey: null };
        }

        // OIDC creds are short-lived STS creds. They flow through the same
        // path as the existing 'temp' option, so downstream code (awsState,
        // signing, retries) needs no special-casing.
        const effectiveAuth = ($scope.settings.auth === 'oidc') ? 'temp' : $scope.settings.auth;
        SharedService.changeSettings(Object.assign({}, $scope.settings, { auth: effectiveAuth }));
    };
}

//
// UploadController: code associated with the Upload dialog where the
// user reviews the list of dropped files and request upload to S3.
//
// eslint-disable-next-line no-shadow
function UploadController($scope, SharedService) {
    DEBUG.log('UploadController init');
    window.uploadScope = $scope; // for debugging
    $scope.upload = {
        button: null, title: null, files: [], uploads: [],
    };

    // Cache jquery selectors
    const $btnUpload = $('#upload-btn-upload');
    const $btnCancel = $('#upload-btn-cancel');

    // Add new click handler for Cancel button
    $btnCancel.click((e2) => {
        e2.preventDefault();

        // If uploads still in progress then cancel them all
        if ($scope.upload.uploads && $scope.upload.uploads.length > 0) {
            console.log(`Cancel ${$scope.upload.uploads.length} uploads`);
            $scope.upload.uploads.forEach(upl => upl.abort());
            $scope.upload.uploads = [];
        } else {
            console.log('Close upload modal');
            $('#UploadModal').modal('hide');
        }
    });

    //
    // Upload a list of local files to the provided bucket and prefix
    //
    $scope.uploadFiles = (Bucket, prefix) => {
        $scope.$apply(() => {
            $scope.upload.uploads = [];
            $scope.upload.uploading = true;
        });

        DEBUG.log('Dropped files:', $scope.upload.files);

        $scope.upload.files.forEach((file, ii) => {
            DEBUG.log('File:', file);
            DEBUG.log('Index:', ii);

            $(`#upload-td-${ii}`).html(
                `<div class="progress"><span id="upload-td-progress-${ii}" class="progress-bar" data-percent="0">0%</span></div>`,
            );

            const s3 = awsState.s3();
            const params = {
                Body: file.file, Bucket, Key: (prefix || '') + (file.file.fullPath ? file.file.fullPath : file.file.name), ContentType: file.file.type,
            };

            const upl = new LibStorage.Upload({ client: s3, params });
            $scope.$apply(() => {
                $scope.upload.uploads.push(upl);
            });

            const funcprogress = (evt) => {
                DEBUG.log('File:', file, 'Part:', evt.part, evt.loaded, 'of', evt.total);
                const pc = evt.total ? ((evt.loaded * 100.0) / evt.total) : 0;
                const pct = Math.round(pc);
                const pcts = `${pct}%`;
                const col = $(`#upload-td-progress-${ii}`);
                col.attr('data-percent', pct);
                col.css('width', pcts).text(pcts);
            };

            const funccancelled = (_file) => {
                const col = $(`#upload-td-progress-${ii}`);
                col.attr('data-percent', 100);
                col.css('width', '100%').text('Cancelled');
                col.addClass('progress-bar-danger');
            };

            const funcsend = (err, data) => {
                let count = $btnUpload.attr('data-filecount');
                DEBUG.log('Upload count was', count, 'now', count - 1);
                $btnUpload.attr('data-filecount', --count);

                if (err) {
                    // AccessDenied is a normal consequence of lack of permission
                    // and we do not treat this as completely unexpected
                    if (err.code === 'AccessDenied' || err.name === 'AccessDenied') {
                        $(`#upload-td-${ii}`).html('<span class="uploaderror">Access Denied</span>');
                    } else if (err.code === 'RequestAbortedError'
                        || err.name === 'RequestAbortedError'
                        || err.name === 'AbortError') {
                        DEBUG.log('Abort upload:', file);
                        funccancelled(file);
                        $btnUpload.hide();
                        $btnCancel.text('Close');
                    } else {
                        DEBUG.log(JSON.stringify(err));
                        $(`#upload-td-${ii}`).html(`<span class="uploaderror">Failed:&nbsp${err.code || err.name}</span>`);
                        SharedService.showError(params, err);
                    }
                } else {
                    DEBUG.log('Uploaded', file.file.name, 'to', data.Location);
                    const col = $(`#upload-td-progress-${ii}`);
                    col.attr('data-percent', 100);
                    col.css('width', '100%').text('100%');
                    col.addClass('progress-bar-success');

                    $scope.$apply(() => {
                        $scope.upload.button = `Upload (${count})`;
                        $scope.upload.uploads = $scope.upload.uploads.filter(f => f !== upl);
                    });
                }

                // If all files complete then update buttons and refresh view
                if (count === 0) {
                    $btnUpload.hide();
                    $btnCancel.text('Close');
                    SharedService.viewRefresh();
                }
            };

            // Kick off the upload and report progress
            upl.on('httpUploadProgress', funcprogress);
            upl.done().then(
                (data) => funcsend(null, data),
                (err) => funcsend(normalizeAwsError(err), null),
            );
        });
    };

    // Wrap readEntries in a promise to make working with readEntries easier
    async function readEntriesPromise(directoryReader) {
        try {
            return new Promise((resolve, reject) => {
                directoryReader.readEntries(resolve, reject);
            });
        } catch (err) {
            DEBUG.log(err);
            return undefined;
        }
    }

    // Get all the entries (files or sub-directories) in a directory
    // by calling readEntries until it returns empty array
    async function readAllDirectoryEntries(directoryReader) {
        const entries = [];
        let readEntries = await readEntriesPromise(directoryReader);
        while (readEntries.length > 0) {
            entries.push(...readEntries);
            readEntries = await readEntriesPromise(directoryReader);
        }
        return entries;
    }

    // Retrieve File object from FileEntry
    async function filePromise(fileEntry) {
        try {
            return new Promise((resolve, reject) => {
                fileEntry.file(resolve, reject);
            });
        } catch (err) {
            DEBUG.log(err);
            return undefined;
        }
    }

    // Get all files recursively
    async function getAllFileEntries(dataTransferItemList) {
        const fileEntries = [];
        const queue = [];
        for (let i = 0; i < dataTransferItemList.length; i++) {
            const dtItem = dataTransferItemList[i];
            queue.push(typeof dtItem.webkitGetAsEntry === 'function' ? dtItem.webkitGetAsEntry() : dtItem.getAsEntry());
        }
        while (queue.length > 0) {
            const entry = queue.shift();
            if (entry) {
                if (entry.isFile) {
                    const file = await filePromise(entry);
                    file.fullPath = entry.fullPath.substring(1);
                    fileEntries.push(file);
                } else if (entry.isDirectory) {
                    const reader = entry.createReader();
                    queue.push(...await readAllDirectoryEntries(reader));
                }
            }
        }
        return fileEntries;
    }

    // Wrapper to get files safely
    async function getFilesList(dataTransfer) {
        if (dataTransfer.items.length > 0) {
            if (typeof dataTransfer.items[0].webkitGetAsEntry === 'function' ||
                typeof dataTransfer.items[0].getAsEntry === 'function') {
                return getAllFileEntries(dataTransfer.items);
            }

            DEBUG.log('Cannot do folders upload, falling back to files only');
            return dataTransfer.files;
        }

        return [];
    }

    //
    // Drag/drop handler for files to be uploaded
    //
    $scope.dropZone = (target) => {
        target
            .on('dragover', () => {
                target.addClass('dragover');
                return false;
            })
            .on('dragend dragleave', () => {
                target.removeClass('dragover');
                return false;
            })
            .on('drop', async (e) => {
                DEBUG.log('Dropped files');
                e.stopPropagation();
                e.preventDefault();

                target.removeClass('dragover');

                $bl.addClass('fa-spin');
                const files = SharedService.hasAddedFiles()
                    ? SharedService.getAddedFiles()
                    : await getFilesList(e.originalEvent.dataTransfer);
                $bl.removeClass('fa-spin');

                if (!files.length) {
                    DEBUG.log('Nothing to upload');
                    return false;
                }

                $scope.$apply(() => {
                    $scope.upload.files = [];
                    for (let ii = 0; ii < files.length; ii++) {
                        const fileii = files[ii];
                        DEBUG.log('File:', fileii.name, 'Size:', fileii.size, 'Type:', fileii.type);

                        $scope.upload.files.push({
                            file: fileii,
                            name: fileii.fullPath || fileii.name,
                            type: fileii.type,
                            size: bytesToSize(fileii.size),
                            short: path2short(fileii.fullPath || fileii.name),
                        });
                    }
                });

                const { bucket } = SharedService.getSettings();
                const prefix = SharedService.getViewPrefix();

                // Remove any prior click handler from Upload button
                $btnUpload.unbind('click');

                // Add new click handler for Upload button
                $btnUpload.click((e2) => {
                    e2.preventDefault();
                    $scope.uploadFiles(bucket, prefix);
                });

                // Reset buttons for initial use
                $btnUpload.show();
                $btnCancel.text('Cancel');

                // Bind file count into button
                $btnUpload.attr('data-filecount', files.length);
                $scope.$apply(() => {
                    $scope.upload.title = `${bucket}/${prefix || ''}`;
                    $scope.upload.button = `Upload (${files.length})`;
                    $scope.upload.uploading = false;
                });

                // Reset files selector
                if (SharedService.hasAddedFiles()) {
                    SharedService.resetAddedFiles();
                    $('#addedFiles').val('');
                }

                // Launch the uploader modal
                $('#UploadModal').modal({ keyboard: true, backdrop: 'static' });

                return false;
            });
    };

    // Enable dropzone behavior and highlighting
    $scope.dropZone($('.dropzone'));

    // Simulate drop event on change of files selector
    $('#addedFiles').on('change', (e) => {
        SharedService.addFiles(e.target.files);
        $('.dropzone').trigger('drop');
    });
}

//
// ErrorController: code associated with displaying runtime errors.
//
function ErrorController($scope) {
    DEBUG.log('ErrorController init');
    window.errorScope = $scope; // for debugging
    $scope.error = {
        errors: [], message: '',
    };

    $scope.$on('broadcastError', (e, args) => {
        DEBUG.log('ErrorController', 'broadcast error', args);

        $scope.$apply(() => {
            Object.assign($scope.error, args);
            DEBUG.log('scope errors', $scope.error.errors);
        });

        // Launch the error modal
        $('#ErrorModal').modal({ keyboard: true, backdrop: 'static' });
    });
}

//
// TrashController: code associated with the Trash modal where the user can
// delete objects.
//
// eslint-disable-next-line no-shadow
function TrashController($scope, SharedService) {
    DEBUG.log('TrashController init');
    window.trashScope = $scope; // for debugging
    $scope.trash = { title: null, button: null, objects: [] };

    // Cache jquery selectors
    const $btnDelete = $('#trash-btn-delete');
    const $btnCancel = $('#trash-btn-cancel');

    //
    // Delete all objects under the given keys from the provided S3 bucket.
    // Uses batched deleteObjects (up to 1000 per call), full pagination
    // via listObjectsV2, and exponential backoff for throttle/retry handling.
    //
    $scope.deleteFiles = async (Bucket, objects) => {
        DEBUG.log('Delete files:', objects);

        $scope.$apply(() => {
            $scope.trash.trashing = true;
            $scope.trash.button = 'Listing...';
        });

        const s3 = awsState.s3();
        const delimiter = SharedService.getSettings().delimiter;

        // Helper: exponential backoff wrapper for any S3 command
        async function s3CallWithRetry(CommandCtor, params, maxRetries = 5) {
            for (let attempt = 0; attempt <= maxRetries; attempt++) {
                try {
                    return await s3.send(new CommandCtor(params));
                } catch (rawErr) {
                    const err = normalizeAwsError(rawErr);
                    const code = err.code || err.name;
                    const status = err.statusCode || (err.$metadata && err.$metadata.httpStatusCode);
                    const retryable = err.retryable
                        || code === 'SlowDown'
                        || code === 'Throttling'
                        || code === 'ThrottlingException'
                        || code === 'ServiceUnavailable'
                        || status === 503
                        || status === 429;

                    if (retryable && attempt < maxRetries) {
                        // Exponential backoff: 1s, 2s, 4s, 8s, 16s + jitter
                        const baseDelay = Math.pow(2, attempt) * 1000;
                        const jitter = Math.random() * 1000;
                        DEBUG.log(`Throttled (${code}), retry ${attempt + 1} in ${Math.round(baseDelay + jitter)}ms`);
                        await new Promise(r => setTimeout(r, baseDelay + jitter));
                    } else {
                        throw err;
                    }
                }
            }
        }

        // Helper: interleaved list-and-delete for a prefix.
        // Lists one page of keys at a time (up to 1000) and deletes
        // that batch before listing the next page, so we never hold
        // more than one page of keys in memory.
        // Returns the number of successfully deleted keys.
        async function listAndDelete(Prefix, progressOffset) {
            const BATCH_SIZE = 1000; // S3 deleteObjects limit
            let ContinuationToken;
            let deletedCount = 0;

            do {
                // --- LIST one page ---
                const listParams = { Bucket, Prefix, MaxKeys: BATCH_SIZE, ContinuationToken };
                const data = await s3CallWithRetry(S3.ListObjectsV2Command, listParams);

                const keys = [];
                if (data.Contents) {
                    for (const obj of data.Contents) {
                        keys.push(obj.Key);
                    }
                }

                ContinuationToken = data.IsTruncated
                    ? data.NextContinuationToken
                    : undefined;

                if (keys.length === 0) break;

                // --- DELETE this batch ---
                const deleteParams = {
                    Bucket,
                    Delete: {
                        Objects: keys.map(Key => ({ Key })),
                        Quiet: true,
                    },
                };
                const result = await s3CallWithRetry(S3.DeleteObjectsCommand, deleteParams);

                let batchErrors = 0;
                if (result.Errors && result.Errors.length > 0) {
                    batchErrors = result.Errors.length;
                    for (const e of result.Errors) {
                        DEBUG.log('Failed to delete', e.Key, e.Code, e.Message);
                    }
                }

                deletedCount += keys.length - batchErrors;
                DEBUG.log(`Deleted batch of ${keys.length} keys (${deletedCount + progressOffset} total so far)`);

                $scope.$apply(() => {
                    $scope.trash.button = `Deleted ${deletedCount + progressOffset}...`;
                });
            } while (ContinuationToken);

            return deletedCount;
        }

        // Helper: delete a single batch of already-known keys (up to 1000)
        async function deleteSingleBatch(keys, progressOffset) {
            const deleteParams = {
                Bucket,
                Delete: {
                    Objects: keys.map(Key => ({ Key })),
                    Quiet: true,
                },
            };
            const result = await s3CallWithRetry(S3.DeleteObjectsCommand, deleteParams);

            let batchErrors = 0;
            if (result.Errors && result.Errors.length > 0) {
                batchErrors = result.Errors.length;
                for (const e of result.Errors) {
                    DEBUG.log('Failed to delete', e.Key, e.Code, e.Message);
                }
            }

            const deleted = keys.length - batchErrors;
            DEBUG.log(`Deleted batch of ${keys.length} individual keys (${deleted + progressOffset} total so far)`);
            return deleted;
        }

        // Main logic: interleave list/delete so we never accumulate all
        // keys in memory. Folders are streamed via listAndDelete; bare
        // object keys are collected into a small buffer and flushed in
        // batches of up to 1000.
        const BATCH_SIZE = 1000;
        let totalDeleted = 0;
        const pendingKeys = []; // buffer for individual (non-folder) keys
        const deletedSet = new Set(); // track keys already deleted by folder passes

        try {
            for (let ii = 0; ii < objects.length; ii++) {
                const key = objects[ii].Key;

                if (isfolder(key) && delimiter) {
                    // Flush any pending individual keys first so progress
                    // stays coherent
                    if (pendingKeys.length > 0) {
                        const batch = pendingKeys.splice(0, pendingKeys.length);
                        const deleted = await deleteSingleBatch(batch, totalDeleted);
                        totalDeleted += deleted;
                        $scope.$apply(() => {
                            $scope.trash.button = `Deleted ${totalDeleted}...`;
                        });
                    }

                    // Folder: stream list/delete one page at a time
                    try {
                        const deleted = await listAndDelete(key, totalDeleted);
                        totalDeleted += deleted;
                    } catch (err) {
                        if (err.code === 'AccessDenied') {
                            $(`#trash-td-${ii}`).html('<span class="trasherror">Access Denied</span>');
                        } else {
                            DEBUG.log(JSON.stringify(err));
                            $(`#trash-td-${ii}`).html(`<span class="trasherror">Failed:&nbsp;${err.code}</span>`);
                            SharedService.showError({ Bucket, Prefix: key }, err);
                        }
                        continue;
                    }
                } else {
                    // Buffer individual keys; flush when we reach a full batch
                    if (!deletedSet.has(key)) {
                        pendingKeys.push(key);
                        deletedSet.add(key);
                    }
                    if (pendingKeys.length >= BATCH_SIZE) {
                        const batch = pendingKeys.splice(0, BATCH_SIZE);
                        const deleted = await deleteSingleBatch(batch, totalDeleted);
                        totalDeleted += deleted;
                        $scope.$apply(() => {
                            $scope.trash.button = `Deleted ${totalDeleted}...`;
                        });
                    }
                }
            }

            // Flush remaining individual keys
            if (pendingKeys.length > 0) {
                const deleted = await deleteSingleBatch(pendingKeys, totalDeleted);
                totalDeleted += deleted;
            }

            DEBUG.log(`Total keys deleted: ${totalDeleted}`);

            // Mark all top-level items as deleted in the UI
            for (let ii = 0; ii < objects.length; ii++) {
                $(`#trash-td-${ii}`).html('<span class="trashdeleted">Deleted</span>');
            }
        } catch (err) {
            DEBUG.log('Delete failed:', JSON.stringify(err));
            SharedService.showError({ Bucket }, err);

            for (let ii = 0; ii < objects.length; ii++) {
                if (err.code === 'AccessDenied') {
                    $(`#trash-td-${ii}`).html('<span class="trasherror">Access Denied</span>');
                } else {
                    $(`#trash-td-${ii}`).html(`<span class="trasherror">Failed:&nbsp;${err.code}</span>`);
                }
            }
        }

        // Update UI after all deletions complete
        $scope.$apply(() => {
            $scope.trash.button = 'Delete (0)';
            $scope.trash.trashing = false;
        });
        $btnDelete.hide();
        $btnCancel.text('Close');
        SharedService.viewRefresh();
    };

    $scope.$on('broadcastTrashObjects', (e, args) => {
        DEBUG.log('TrashController', 'broadcast trash objects', args);

        $scope.trash.objects = [];

        // Populate scope trash object array with objects to be deleted
        for (let ii = 0; ii < args.keys.length; ii++) {
            const obj = args.keys[ii];
            DEBUG.log('Object to be deleted:', obj);

            const object = path2short(isfolder(obj.Key)
                ? prefix2folder(obj.Key)
                : fullpath2filename(obj.Key));

            const folder = path2short(isfolder(obj.Key)
                ? prefix2parentfolder(obj.Key)
                : fullpath2pathname(obj.Key));

            const lastmodified = isfolder(obj.Key)
                ? ''
                : moment.min(moment(obj.LastModified), moment()).fromNow();

            const timestamp = obj.LastModified
                ? moment(obj.LastModified).local().format('YYYY-MM-DD HH:mm:ss')
                : '';

            const objectclass = isfolder(obj.Key)
                ? ''
                : mapStorage[obj.StorageClass];

            const size = isfolder(obj.Key)
                ? ''
                : bytesToSize(obj.Size);

            $scope.trash.objects.push({
                object,
                folder,
                lastmodified,
                timestamp,
                objectclass,
                size,
            });
        }

        // Remove any prior click handler from Delete button
        $btnDelete.unbind('click');

        // Add new click handler for Delete button
        $btnDelete.click((e2) => {
            e2.preventDefault();
            $scope.deleteFiles(args.bucket, args.keys);
        });

        // Reset buttons for initial use
        $btnDelete.show();
        $btnCancel.text('Cancel');

        // Bind file count into button
        $btnDelete.attr('data-filecount', args.keys.length);
        $scope.trash.count = args.keys.length;
        $scope.trash.button = `Delete (${args.keys.length})`;
        $scope.trash.trashing = false;

        $('#TrashModal').modal({ keyboard: true, backdrop: 'static' });
    });
}

// Create Angular module and attach factory and controllers
angular.module('aws-js-s3-explorer', [])
    .factory('SharedService', SharedService)
    .controller('ErrorController', ErrorController)
    .controller('ViewController', ViewController)
    .controller('AddFolderController', AddFolderController)
    .controller('InfoController', InfoController)
    .controller('SettingsController', SettingsController)
    .controller('UploadController', UploadController)
    .controller('TrashController', TrashController);

$(document).ready(() => {
    DEBUG.log('Version jQuery', $.fn.jquery);

    // v3 has no AWS.config global. Active region and credentials live in
    // the `awsState` wrapper above; awsState defaults the region to
    // 'us-east-1' if no one has set one.

    // Show navbuttons
    $('#navbuttons').removeClass('hidden');

    // Close handler for the alert
    $('[data-hide]').on('click', (e) => {
        $(e.currentTarget).parent().hide();
    });

    // Initialize the moment library (for time formatting utilities) and
    // launch the initial Settings dialog requesting bucket & credentials.
    moment().format();
    $('#SettingsModal').modal({ keyboard: true, backdrop: 'static' });
});
