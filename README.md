# Bucket Explorer

*To browse a public S3 dataset, use the original read-only project: [awslabs/aws-js-s3-explorer](https://github.com/awslabs/aws-js-s3-explorer).*

*Building your own React-based page that needs similar functionality? See AWS Amplify UI's [Storage Browser for Amazon S3](https://ui.docs.amplify.aws/react/connected-components/storage/storage-browser).*

Bucket Explorer is a browser-based Amazon S3 bucket browser. It uses the AWS SDK for JavaScript (v3) directly in the browser to **list, upload, download, and delete** objects in an S3 bucket. There is no backend server - everything runs client-side.

It is a modernized fork/rewrite of the read-only upstream project
[`awslabs/aws-js-s3-explorer`](https://github.com/awslabs/aws-js-s3-explorer).

> **No anonymous access.** Unlike the original tool, public/anonymous
> bucket browsing has been removed - you always authenticate (IAM keys,
> temporary credentials, or OIDC). Keep your buckets private and grant access through IAM.

![Main view](screenshots/bucket-explorer-main-private.png)

## Features

- **Browse** a bucket folder-by-folder (delimiter `/`) or as a flat object list. The flat list shows real objects only: the zero-byte folder placeholders that *Create folder* leaves are hidden (they still appear as folders in folder view, and the object count excludes them).
- **Upload** individual files or **whole folders** - drag-and-drop, a file picker, or a dedicated folder picker (directory structure preserved as key prefixes). Large files use multipart uploads with per-file progress and cancel. Once files are uploaded you can copy the URL of any single object, copy every uploaded object's URL at once, and copy the `s3://` URIs of the folders a folder upload created - all built locally, with no request made.
- **Download** selected objects/folders:
  - Chromium browsers stream straight to a folder you choose (File System Access API), handling very large files. Paths are **relative to the folder you're browsing**: downloading `cat.png` from inside `photos/2026/` gives you `cat.png`, and a selected sub-folder keeps its structure below that. The download **fails closed per file**: names that already exist in that folder and hidden files or folders (names starting with a dot) are skipped unless you tick the matching option, unsafe names (`..`, reserved device names, control characters) are refused, and the list flags what will be skipped before you pick the folder. See [Downloading into a local folder](#downloading-into-a-local-folder).
  - Other browsers (Firefox/Safari) download per-object via pre-signed URLs. The browser can't create folders, so the same relative path is flattened into the filename (`trip/day1.jpg` becomes `trip_day1.jpg`).
- **Open** a single object by clicking its row. Images, PDFs and text files (logs, JSON, CSV, config, source code) open in a new tab; `.html`, `.svg` and `.xml` open as **source** (view-source), they are not rendering; anything else downloads.
- **Delete** objects and folders (expanded and deleted page by page with
  retry). Before anything is deleted the dialog **counts the objects the
  selection really covers** and shows the total size, warns when the bucket is
  not versioned, requires large deletes to be **confirmed by typing the count**,
  and can be **stopped mid-delete**. See
  [Protect the bucket against accidental deletion](#protect-the-bucket-against-accidental-deletion).
- **Create folders** (zero-byte objects with a trailing slash).
- **View** a bucket's CORS configuration and bucket policy.
- **Optional session persistence** with a live **expiry countdown** (amber under 30 min, red under 15 min) and a pre-upload warning so a large upload isn't started against credentials that will expire mid-transfer.
- **Light and dark mode.** The sun/moon button at the top right switches themes; light is the default. The choice is remembered in the browser's `localStorage` (it's the only thing the app stores there, and it survives sign-out).

## Authentication

Bucket Explorer supports three ways to authenticate (there is no anonymous mode):

- **Sign in with OIDC** - OAuth 2.0 Authorization Code + PKCE, exchanged for temporary credentials via STS. See [OIDC sign-in](#oidc-sign-in). Shown only when a deployer-supplied `config.json` is present.
- **Temporary STS credentials** (access key + secret + session token).
- **Long-term IAM access key + secret**, optionally protected by **MFA**. Long-term access keys are **not the preferred way to authenticate** - AWS recommends identity federation and short-lived credentials over long-lived keys ([IAM security best practices](https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices-use-cases.html): [use temporary credentials with federation](https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices.html#bp-users-federation-idp) and [update/avoid long-term access keys](https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices.html#update-access-keys)). This method is therefore **hidden by default** and only appears when the deployment's `config.json` sets `"allow-access-keys": true`.

The `allow-access-keys` flag is a deployment default published in a public file, not a security control: it stops the app from offering long-term keys, but it cannot stop someone from using their keys with another client.

**Where temporary credentials come from.** For the *Temporary STS credentials* method, obtain a session (access key + secret + session token) from the AWS CLI or the access portal: `aws sts get-session-token` for a short-lived session from an IAM user; `aws configure export-credentials` after `aws sso login`; or copy the three values from the IAM Identity Center access portal's **Command line or programmatic access** dialog.

## How it works

- **No build step for the app itself.** The Vue 3 application under `app/` is shipped as ES modules and loaded by the browser as-is (via an import map in `index.html`).
- The **AWS SDK for JavaScript v3** is bundled by esbuild into `vendor/aws-sdk-bundle.js` (committed to the repo) and exposed as a browser global.
- **Vue 3, Bootstrap 5, and Font Awesome are vendored**, not loaded from a CDN. They are committed under `vendor/` and served from the app's own origin, so the explorer makes **no third-party requests at runtime** and works in environments with restricted external network access. Font Awesome ships `.woff2` webfonts only (~300 KB instead of ~1 MB).
- OIDC sign-in is a small hand-rolled PKCE client (`oidc-client.js`); there is no third-party auth library and no backend.

## Build

Building is **optional for deployment** - everything the browser loads is
committed (the SDK bundle and the vendored libraries under `vendor/`) and the app
has no build step, so the repo's runtime files can be deployed as-is (see
[Deployment](#deployment)).
Build with [Node.js](https://nodejs.org/) only to assemble a clean `dist/`, or to refresh `vendor/` after bumping a dependency. From the repository root:

```bash
npm install    # once
npm run build  # refresh vendor/ from node_modules and assemble dist/
```

`npm run build` produces a `dist/` directory containing exactly the files to deploy: `index.html`, `explorer.css`, `oidc-client.js`, `callback.html`, the whole `app/` tree, `vendor/` (the SDK bundle plus Vue, Bootstrap and Font Awesome), `THIRD-PARTY-LICENSES`, and `config.json` if you created one.

The build re-copies the vendored libraries out of `node_modules` on every run and
fails if an installed version doesn't match the one declared in
`vendored-libs.mjs`, so the committed assets, the `package.json` pins and the
license notices cannot drift apart. To bump one of them: change the version in
both `package.json` and `vendored-libs.mjs`, run `npm install && npm run build`,
then commit the refreshed `vendor/`, `dist/` and `THIRD-PARTY-LICENSES`.

Other useful scripts:

```bash
npm test                      # code-level test suite (node --test) + SDK bundle smoke test
npm run lint                  # ESLint over the whole repository
npm run test:licenses         # check THIRD-PARTY-LICENSES is in sync with its generator
node scripts/smoke-test.mjs   # verify the bundled SDK exports (also runs as part of npm test)
```

### Tests

`npm test` runs 220 tests with Node's built-in runner. There is no browser and
no test framework: the app's **real** modules are loaded under Node against a
fake AWS SDK and a minimal fake browser environment (`test/helpers/`), so no
new dependencies are needed and no network call is ever made. What it covers:

| File | Area |
|------|------|
| `test/harness.test.mjs` | the fakes themselves, so a harness bug cannot be mistaken for a passing test |
| `test/store-session.test.mjs` | session-persistence security: raw IAM keys and the OIDC `id_token` never reach `sessionStorage`, expiry handling, sign-out, MFA sign-in with the keys in the form and the session length from `config.json` (a refused code leaves the open session as it was) |
| `test/oidc-client.test.mjs` | the PKCE popup client: S256 challenge, no client secret, CSRF `state` and origin defenses |
| `test/s3-service.test.mjs` | the AWS layer: client config, presigning (incl. the pinned click-to-open Content-Type), retry/backoff, delete batching, download strategies, object keys as local paths, a clear message when no MFA device is registered |
| `test/store-oidc.test.mjs` | OIDC orchestration: config validation, role claims, role switching |
| `test/store-access-keys.test.mjs` | the `allow-access-keys` opt-in: the flag is read with/without an idp block, non-boolean values count as false, the hidden `auth` method falls back to OIDC or temp, and `applySettings` refuses it |
| `test/store-flat-view.test.mjs` | the flat view hides zero-byte folder markers (nested ones and one ending a listing page too) and leaves them out of the object count; folder view still lists the folder |
| `test/utils.test.mjs` | date/path/size helpers and drag-and-drop directory expansion |
| `test/object-table.test.mjs` | the object table's click-to-open goes through the pinned-type presign |
| `test/download-modal.test.mjs` | the download modal's fail-closed defaults and per-row outcomes on the File System Access path, local paths relative to the folder being browsed, and a finished row's progress bar spanning the whole track |
| `test/app-shell.test.mjs` | the sign-out control is always reachable while a bucket is open, and clears the credentials |
| `test/modal-layout.test.mjs` | every dialog keeps its header and footer in view on a short window: scrollable, with header, body and footer directly inside `.modal-content`; the transfer dialogs' progress bars carry their message as a tooltip; the Settings error alert sits between the body and the footer |
| `test/settings-modal.test.mjs` | the Settings bucket check: nothing sent for an invalid name, incomplete credentials or MFA mode; one request per region + bucket + credentials combination; late answers dropped; what each result shows; a failed Open bucket's message shown in the dialog until the next try or close |
| `test/upload-modal.test.mjs` | the upload dialog's copy-URL controls: one object's URL, every uploaded object's URL and the folders' `s3://` URIs, skipping rows that did not upload; a missing or refusing clipboard is reported, never thrown; a finished row's progress bar spans the whole track |
| `test/theme.test.mjs` | light/dark theme: light by default, the stored choice is applied, unknown stored values never reach the page, a broken `localStorage` doesn't break the theme |
| `test/no-external-assets.test.mjs` | `index.html` and `callback.html` reference no external origin or known CDN host, and `index.html` loads Vue, Bootstrap, Font Awesome and the SDK bundle from `vendor/` |

The six component tests run the Vue components' methods or read their
templates as strings, without Vue or a DOM. Not covered: template rendering and
anything requiring a real browser or IdP, so the sign-in popup, the streaming
download path and large uploads still warrant a manual check before a release.

To try it locally, serve the repository root and open it in a browser:

```bash
python3 -m http.server 8765 --bind 127.0.0.1
# open http://localhost:8765/
```

Then, in **Settings** (it opens by itself on first load), choose the region and bucket, provide credentials (or sign in with OIDC), and click **Open bucket**.

Under the bucket field, Settings tells you whether the region, bucket and credentials work together before you open it: green when the bucket answered, amber when it exists but your credentials were refused (with the reason, e.g. a mistyped secret key or a missing `s3:ListBucket`), red when it can't be reached or the name breaks S3's naming rules. "Can't reach" means the bucket doesn't exist, is in another region, or its CORS rules don't allow this site; a browser can't tell those three apart (S3 adds the CORS header a browser needs from the bucket's own configuration, and a missing bucket has none). The check is one signed request, sent when you leave the bucket field, pick a saved bucket, change the region, or finish entering credentials, never while you type the name, so a half-typed name never reaches someone else's bucket. With MFA it waits for **Open bucket**, so the code is not used up. It is advisory: only an invalid name disables **Open bucket**.

### Around the page

- **Top bar:** the bucket you're in, then the toolbar - new folder, upload files, upload folder, info, refresh, settings, sign out - and the light/dark toggle at the far right. The **Download** and **Delete** buttons appear once you tick at least one row and show how many rows are selected. When the session has an expiry, a countdown pill sits in front of the toolbar.
- **Path bar:** the breadcrumb (click any segment to jump up), a *Hide folders* switch (folder view only; flat view already hides the zero-byte folder placeholders), and the object count.
- **Table:** click a folder to enter it, click an object to open it, tick the checkbox to select it. Folders are bold; objects get an icon from their extension. Drop files anywhere on the page to upload them into the current folder.

## Configuration

Deployer configuration lives in a `config.json` file next to `index.html`. 
Copy the provided template to start:

```bash
cp config.example.json config.json
```

`config.json` controls three things: it enables the **Sign in with OIDC** option, it can reveal the **long-term IAM access-key** sign-in method (`allow-access-keys`, hidden by default), and it turns on **session persistence** (`persist-session`), which applies to *all* auth modes - IAM keys, MFA, temporary credentials, and OIDC. Without `config.json`, the OIDC and long-term access-key options are hidden, sessions are not persisted, and only temporary STS credentials are offered. Nothing in `config.json` is a secret (the OIDC
client is public and uses PKCE - no client secret).

The **Sign in with OIDC** option still requires **both** an `idp` and an `aws` block. The top-level flags (`allow-access-keys`, `persist-session`, `role-selection`) are read whenever `config.json` exists, so `persist-session` and `allow-access-keys` no longer need an `idp` section.

> **Upgrading from an earlier version.** Two behaviors changed. A deployment with **no `config.json`** used to offer the long-term IAM access-key method (with MFA); it no longer does - to keep offering it, add a `config.json` with `"allow-access-keys": true`. And `"persist-session": true` set in a `config.json` that had no `idp` block used to be silently ignored; it is now honoured whenever the file exists.

**Single-role OIDC (default)** - the app assumes one IAM role via STS
`AssumeRoleWithWebIdentity`:

```json
{
  "idp": {
    "authorizeUrl": "https://YOUR-IDP/oauth2/authorize",
    "tokenUrl":     "https://YOUR-IDP/oauth2/token",
    "clientId":     "YOUR-CLIENT-ID",
    "scope":        "openid"
  },
  "aws": {
    "region":  "us-east-1",
    "roleArn": "arn:aws:iam::111122223333:role/BucketExplorerUser",
    "durationSeconds": 3600
  },
  "role-selection": false,
  "persist-session": false
}
```

**Multi-role OIDC (`role-selection: true`)** - the app vends credentials
through a Cognito Identity Pool and shows a role picker;
`aws.roleArn`/`aws.durationSeconds` are ignored in this mode:

```json
{
  "idp": {
    "authorizeUrl": "https://YOUR-POOL-DOMAIN.auth.us-east-1.amazoncognito.com/oauth2/authorize",
    "tokenUrl":     "https://YOUR-POOL-DOMAIN.auth.us-east-1.amazoncognito.com/oauth2/token",
    "clientId":     "YOUR-USER-POOL-APP-CLIENT-ID",
    "scope":        "openid",
    "identityProvider": "EntraID"
  },
  "aws": {
    "region": "us-east-1",
    "identityPoolId": "us-east-1:00000000-0000-0000-0000-000000000000",
    "identityPoolRegion": "us-east-1",
    "loginProviderKey": "cognito-idp.us-east-1.amazonaws.com/us-east-1_XXXXXXXXX"
  },
  "role-selection": true,
  "persist-session": false
}
```

- `allow-access-keys: true` reveals the long-term IAM access-key sign-in method (optionally with MFA) in Settings. Default `false`: the method is hidden and only temporary STS credentials (and OIDC, when configured) are offered. Long-term keys are not the preferred way to authenticate; see [Authentication](#authentication). The flag is a deployment default, not a security control.
- `persist-session: true` caches the active temporary (session-token) credentials + view state in `sessionStorage` so a page reload skips
  re-authentication. It applies to every auth mode that yields session-token credentials: MFA and temporary STS directly, IAM keys once they're exchanged for STS credentials, and OIDC. Per-tab, cleared on tab close and sign-out, and gated by credential expiry. Raw long-lived IAM keys are never persisted. (Sign out itself is always available while a bucket is open, whether or not sessions are persisted.)
- `role-selection: true` switches the OIDC path to a **Cognito Identity Pool** flow with a role picker (default `false` keeps the single-role behavior above). See [Role selection](#role-selection-multi-role). When enabled, `aws.roleArn`/`aws.durationSeconds` are ignored and `aws.identityPoolId`, `aws.identityPoolRegion`, and `aws.loginProviderKey` are required instead - the app fails fast with a clear message if they're missing (and, in the default mode, if `aws.roleArn` is missing).
- `idp.identityProvider` (optional, either mode) is sent as the hosted UI's `identity_provider` parameter, so the sign-in popup skips the IdP chooser and goes straight to that upstream provider (e.g. a Cognito User Pool federated to Entra ID). Omit it to show the chooser as-is.
- `aws.identityPoolRegion` may differ from `aws.region`: the identity pool can live in another region than the bucket. Multi-role credentials come from the identity pool's enhanced flow and are fixed at ~1 hour (that's why `durationSeconds` does not apply).

## OIDC sign-in

At a high level:

1. The user picks **Sign in with OIDC** and a popup opens to your identity provider's login page.
2. After they authenticate, the app receives an ID token and calls STS
   `AssumeRoleWithWebIdentity` to obtain temporary AWS credentials.
3. Browsing starts with those credentials. Tokens stay in memory (no
   `localStorage`, no backend).

To make this work; you configure, in the AWS account that owns the role in `aws.roleArn`:

- an **IAM OIDC identity provider** for your IdP, and
- an **IAM role** whose trust policy allows `sts:AssumeRoleWithWebIdentity` from that provider, pinned to your OIDC client ID (`aud`).

Works with any standards-compliant OIDC provider that supports Authorization Code + PKCE for public clients (Amazon Cognito, Microsoft Entra ID, Okta, Auth0, Google, Keycloak, …).

**OIDC requires HTTPS.** The PKCE flow uses the Web Crypto API
(`crypto.subtle`), which browsers expose only in a secure context, so sign-in does **not** work over plain `http://` - serve the app over **HTTPS**. The only exception is `http://localhost` for local testing. Most identity providers also require HTTPS redirect URIs (again, except `localhost`).

> Step-by-step, per-provider tutorials (including IAM setup) live in the `tutorials` folder, starting with [OIDC single role](tutorials/oidc-single-role/README.md) for an Amazon Cognito user pool. This section is intentionally high-level.

### Role selection (multi-role)

By default the app assumes a single IAM role (`aws.roleArn`) for every signed-in
user. With `role-selection: true` it instead lets a user pick from the roles
they were granted, using a **Cognito Identity Pool** for enforcement:

1. Sign-in is unchanged (Authorization Code + PKCE against your IdP; set
   `idp.identityProvider` to have the Cognito hosted UI jump straight to an
   upstream provider such as Entra ID).
2. The app reads the granted roles from the id_token's `roles` claim and shows a
   **Role** dropdown in Settings.
3. Picking a role calls the Identity Pool's enhanced flow
   (`GetId` + `GetCredentialsForIdentity`) with the chosen role as
   `CustomRoleArn`. You can switch roles without signing in again.

The pick is **enforced server-side**: Cognito only vends a role that is present
in the token's `cognito:roles` claim and denies anything else, so the picker is
a convenience, not a security boundary. This requires an
`Entra/IdP → Cognito User Pool → Identity Pool` setup where a pre-token-generation
Lambda projects the user's roles into `cognito:roles` (the app side only needs
the three `aws.*` identity-pool fields). The same Lambda also adds the `roles`
claim the picker reads. `cognito:roles` holds the roles of the user's user
pool groups and, with Entra ID, the roles the Lambda maps.
[OIDC multi role](tutorials/oidc-multi-role/README.md) sets this up in the AWS
console with user pool groups.

Two notes: the identity pool may live in a different region from the bucket
(`aws.identityPoolRegion`), and enhanced-flow credentials are fixed at ~1 hour,
so `durationSeconds` does not apply in this mode.

## Deployment

**No build required.** A ready-to-deploy `dist/` is committed to the repo (the AWS SDK is pre-bundled, the browser libraries are vendored, and the app has no build step), so you can deploy without Node - just upload the contents of `dist/`. Add a `config.json` next to `index.html` if you want OIDC sign-in, session persistence, or the long-term IAM access-key sign-in method. Rebuild any time with `npm run build`. Every asset is served from your own origin, so the app needs no outbound internet access and no CDN origin in a CSP or egress allowlist. It's a static site, so any of these work:

- **S3 static hosting.** Upload `dist/` to an S3 bucket and serve it (S3 website hosting or the REST endpoint). Note this *hosting* bucket is separate from the bucket you browse with the tool.
- **S3 + CloudFront with OAC (recommended).** Keep the hosting bucket
  **private** and put **CloudFront** in front of it using **Origin Access Control (OAC)** so only CloudFront can read the bucket. Set the distribution's **Default Root Object** to `index.html`. This gives you HTTPS, caching, and a private origin.
- **Server / container hosting.** `dist/` is plain static files, so serve them from any web server (nginx, Apache) or bake them into a container image (e.g. `COPY dist/ /usr/share/nginx/html`). Useful for on-prem, VPC-internal, or behind your own reverse proxy / authentication.

### The bucket you browse

Independently of where the app is hosted, the **target bucket** (the one you open in the tool) must:

- allow the browser's origin via a **CORS** configuration, and
- be reachable by the credentials/role you sign in with (S3 permissions).

A minimal CORS configuration on the target bucket:

```json
[
  {
    "AllowedOrigins": ["https://origin-domain.example"],
    "AllowedMethods": ["GET", "PUT", "POST", "DELETE", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag", "x-amz-request-id", "x-amz-version-id"],
    "MaxAgeSeconds": 3000
  }
]
```

Grant only the S3 actions you need (e.g. `s3:ListBucket`, `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`) on that bucket to the IAM user or assumed role.

The same CORS rule is what lets the Settings bucket check show green or amber: without it the check, like everything else, can only report that the bucket can't be reached.

Granting `s3:GetBucketVersioning` as well is recommended but optional: the delete
dialog uses it to tell you whether a delete is recoverable, and simply says it
could not check when the permission is missing.

### Protect the bucket against accidental deletion

Deleting a folder in this tool deletes **every object under that prefix**, page by
page. The delete dialog counts the objects first and shows the real total, and
above 100 objects it makes you type that number back - but a confirmed delete on
an unversioned bucket is gone for good. The protection that actually gives you a
way back is on the bucket, not in the app:

- **Enable versioning** on any bucket you browse with write access. Deletes then
  write a delete marker instead of destroying data, and objects can be restored
  by removing that marker. This is the single most useful safeguard here, and the
  delete dialog will tell you when it is on.
- **Consider MFA Delete** for buckets holding data you cannot lose. It requires a
  versioned bucket and can only be turned on by the **bucket owner's root
  credentials** — not by this app, and not by an IAM user or assumed role. Once
  on, permanently deleting a version needs an MFA code, which means this app's
  temporary credentials cannot destroy versions at all. That is the point, and
  it's also the trade-off: expect version deletes from the tool to fail.
- **Lifecycle rules or S3 Object Lock** if you need retention guarantees rather
  than just recoverability.
- **Scope the credentials** Don't grant `s3:DeleteObject` to a role that only
  needs to read. The dialog's typed confirmation is a guard against a mis-click,
  not a permission boundary — anyone holding the credential can call
  `DeleteObjects` directly.

### Downloading into a local folder

On Chromium browsers a folder download asks you for a destination folder and
recreates the objects' folder structure inside it, **relative to the folder you
are browsing**. From inside `photos/2026/`, `cat.png` is saved as `cat.png` and
a selected sub-folder `trip/` as `trip/...`; the `photos/2026/` part is not
recreated locally. (At the bucket root, or in the flat view with no initial
prefix, the full key is the path.) The dialog lists the exact local path of
every row before you pick the folder.

That still means **the object keys in the bucket decide which local paths get
written**, and anyone who can put objects into the bucket chooses those keys.
The app therefore fails closed per file, checking the *local* path it is about
to write, and tells you what it did on every row:

- **Existing files are skipped**, not replaced, unless you tick *Replace files
  that already exist*. A completed download would otherwise silently overwrite
  a local file of the same name (`package.json`, `Makefile`, a document).
- **Hidden files and folders are skipped** (any path segment starting with a
  dot, e.g. `.git/hooks/post-checkout`, `.vscode/tasks.json`, `.env`) unless you
  tick *Include hidden files and folders*. Dropping a new file into an existing
  hidden folder is how a bucket could plant something your editor, shell or git
  would run, so it is never the default.
- **Unsafe names are refused** outright: `.` and `..` segments, control
  characters, Windows reserved device names (`CON`, `NUL`, `COM1`...), names
  ending in a dot or a space (Windows strips those, so `package.json.` would
  write `package.json`), names longer than 255 bytes, and the characters no
  file system accepts — `\ < > : " | ? *`. A refused key never touches the
  disk, not even its parent folders.

The list shows which rows will be skipped before you pick the folder, and the
dialog shows the folder name it is saving into. Prefer an empty folder when you
download something you did not put in the bucket yourself.

Two of those rules are the browser's, not ours, and they apply on **every**
operating system:

- **Characters like `:` are refused even where the OS allows them.** Chromium
  validates each name against a conservative, Windows-safe set on macOS and
  Linux too, and answers an unacceptable name with an opaque `TypeError`. So an
  object keyed `logs/2026-09-18T10:00:00Z.log` — a perfectly legal S3 key —
  cannot be written into the folder you chose. The app reports it on the row
  instead of failing mid-download.
- **A key containing `.` or `..` cannot be fetched by a browser at all.** A
  pre-signed URL signs the path it was built with, but browsers resolve those
  segments away before sending, so S3 sees a different path and rejects the
  signature. Such objects are refused on every path (open, download, folder
  download) rather than sending you to an S3 error page. They are still
  reachable with a client that does not normalise, e.g.
  `curl --path-as-is "$(aws s3 presign s3://bucket/a/../key.txt)"`.

## Screenshots

Folder View:

![Folder View](screenshots/bucket-explorer-folder.png)

Folder Object View:

![Folder Object View](screenshots/bucket-explorer-bucket.png)

## Limitations

- No silent refresh of expiring credentials - when a session expires, sign in again.
- Credentials stay in the page's memory until you **sign out** (the door icon
  in the toolbar), reload, or close the tab. Nothing is written to disk unless
  `persist-session` is on, and even then only to this tab's `sessionStorage`.
  (The light/dark choice is the one exception: it goes to `localStorage`, and
  it is the only thing stored there.) There is no idle timeout: lock your
  screen when you walk away.
- In the default OIDC mode, one IAM role per deployment. In-app multi-role
  selection is available with `role-selection: true`, which requires the
  Cognito User Pool + Identity Pool setup - see
  [Role selection](#role-selection-multi-role).
- Browser-only; there is no backend service.

## License

Licensed under the Apache License, Version 2.0 - see [`LICENSE`](LICENSE).
Third-party components bundled into the deployable output are listed in
[`THIRD-PARTY-LICENSES`](THIRD-PARTY-LICENSES).
