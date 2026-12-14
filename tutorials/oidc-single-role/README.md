# OIDC single role

These steps host Bucket Explorer on Amazon S3 and CloudFront and set up OIDC
sign-in in the default single-role mode, all in the AWS console. Users sign
in with an Amazon Cognito user pool, and the app exchanges their ID token for
temporary credentials of one IAM role through STS
`AssumeRoleWithWebIdentity`. This guide uses local users, which you create in
the pool itself (step 2.6). For the role picker (`role-selection: true`), see
[Role selection](../../README.md#role-selection-multi-role) in the main README.

Any other OIDC provider works instead if it supports the authorization code
flow with PKCE for a public client without a client secret. Part 2 then
becomes that provider's app registration, and Parts 3, 4 and 6 use its issuer
URL, endpoints and client ID. The browser calls the provider's token endpoint
directly, so the provider must allow the app's origin there.

You create:

1. A private S3 bucket and a CloudFront distribution that serve the app over
   HTTPS.
2. A Cognito user pool with an app client and a domain. It signs users in and
   issues the ID token.
3. An IAM OIDC identity provider. It tells STS to trust the pool's tokens.
4. An IAM role, `BucketExplorerUser`. It trusts that provider for your app
   client only and grants access to one bucket.
5. A CORS rule on the bucket you browse, so the browser can call S3.
6. A `config.json` next to the app that points it at all of the above.

## Before you start

You need:

- An AWS account where you can create S3 buckets, CloudFront distributions,
  Cognito user pools, IAM identity providers, roles and policies.
- The bucket you want to browse.
- A copy of this repository. Its committed `dist/` folder is the app, ready
  to upload. No build is needed.

The examples and screenshots use these placeholders. Replace each one with
your own value.

| Placeholder | What it is | Where you get it |
|---|---|---|
| `us-east-1` | Region of the pool and the buckets | Your choice |
| `111122223333` | AWS account ID | Your account |
| `YOUR-APP-BUCKET` | The private bucket that hosts the app | Step 1.1 |
| `d111111abcdef8.cloudfront.net` | Distribution domain name | Step 1.4 |
| `EDFDVBD6EXAMPLE` | Distribution ID | Step 1.4 |
| `YOUR-POOL-NAME` | User pool name, chosen by the console | Step 2.1 |
| `YOUR-POOL-DOMAIN` | Cognito domain prefix | Step 2.4 |
| `YOUR-CLIENT-ID` | App client ID | Step 2.2 |
| `us-east-1_XXXXXXXXX` | User pool ID | Step 2.5 |
| `BucketExplorerUser` | IAM role name | Step 4.3 |
| `YOUR-BUCKET` | The bucket you browse | Your bucket |
| `user@example.com` | Test user | Step 2.6 |

`YOUR-APP-BUCKET` holds only the app. Keep it separate from `YOUR-BUCKET`.
The pool and the buckets can be in different regions. `aws.region` in
`config.json` is the region of `YOUR-BUCKET`.

## Part 1: Host the app

CloudFront serves the app over HTTPS, which OIDC sign-in needs. The bucket
stays private, and Origin Access Control (OAC) lets only your distribution
read it.

Anyone who has the distribution URL can load the app's files and, from
Part 6, `config.json`. Nothing in them is a secret. Listing or changing
`YOUR-BUCKET` still needs a sign-in and the role. To limit who can load the
app, add an AWS WAF rule that allows only your IP ranges (not covered here).

### 1.1 Create the hosting bucket

1. In the S3 console, choose **Create bucket**.
2. Under **Bucket name**, enter `YOUR-APP-BUCKET`.
3. Under **Object Ownership**, keep **ACLs disabled (recommended)**.
   CloudFront expects ACLs disabled on an OAC origin.
4. Keep **Block all public access** selected.
5. Choose **Create bucket**.

   ![S3 Create bucket page with the bucket name YOUR-APP-BUCKET, ACLs disabled (recommended) and Block all public access selected](images/01-s3-create-app-bucket.png)

Leave static website hosting off. OAC works only with the bucket's REST
endpoint.

### 1.2 Upload the app

Upload the contents of `dist/` to the bucket root. If you upload the folder
itself, its name becomes the prefix of every key and the app ends up at
`/dist/index.html`.

1. On your computer, open the repository's `dist/` folder and select
   everything in it: `index.html`, `callback.html`, `explorer.css`,
   `oidc-client.js`, `THIRD-PARTY-LICENSES` and the `app` and `vendor`
   folders. If your `dist/` has a `config.json` from an earlier build, leave
   it out. Part 6 uploads the one you write.
2. In the S3 console, open `YOUR-APP-BUCKET` and choose **Upload**. Drag the
   selection onto the page, or choose **Add files** for the five files and
   **Add folder** once each for `app` and `vendor`.
3. Under **Files and folders**, check that the **Folder** column shows
   `app/` and `vendor/` paths for the files from those folders, then choose
   **Upload**.

   ![S3 Upload page for YOUR-APP-BUCKET with Add files, Add folder and files whose Folder column reads vendor/fontawesome/webfonts/](images/02-s3-upload-app.png)

### 1.3 Create the distribution

1. In the CloudFront console, choose **Distributions** > **Create
   distribution**.
2. On **Choose a plan**, keep **Flat-rate plans** and choose **Choose Free**.
   The Free plan costs $0 a month with no overage charges and includes AWS
   WAF. It covers 1 million requests and 100 GB a month. A distribution on a
   plan cannot be deleted until you cancel the plan (see
   [Clean up](#clean-up)). With **Pay as you go**, each service is billed
   for what you use, AWS WAF included if you turn on its protections.

   ![CloudFront Choose a plan page with Flat-rate plans selected and the Choose Free button on the Free plan](images/03-cloudfront-choose-plan.png)

3. On **Get started**, enter `bucket-explorer-distribution` as the
   **Distribution name** and choose **Single website or app**. Leave
   **Domain setup** empty and choose **Next**.
4. On **Specify origin**, under **Origin type**, choose **Amazon S3**. For
   **S3 origin**, choose **Browse S3** and select `YOUR-APP-BUCKET`.

   ![CloudFront Specify origin page with Amazon S3 as origin type and YOUR-APP-BUCKET.s3.us-east-1.amazonaws.com as S3 origin](images/04-cloudfront-origin.png)

5. Leave **Origin path - optional** empty. CloudFront puts the origin path
   in front of every request path, so a value such as `/index.html` breaks
   every file the app loads.
6. Under **Settings**, keep **Allow private S3 bucket access to CloudFront -
   Recommended** selected, so CloudFront adds a bucket policy for this
   distribution.
7. Under **Origin settings**, choose **Use recommended origin settings**.
   For an S3 origin, this creates the OAC, redirects HTTP to HTTPS, allows
   only `GET` and `HEAD`, and uses the `CachingOptimized` cache policy.
   Choose **Next**.

   ![CloudFront origin Settings with Allow private S3 bucket access to CloudFront selected and Use recommended origin settings](images/05-cloudfront-origin-settings.png)

8. On **Enable security**, keep the protections the Free plan includes and
   choose **Next**.
9. On **Get TLS certificate**, choose **Next**. Without a domain of your own,
   CloudFront uses its certificate for `*.cloudfront.net`.
10. On **Review and create**, check the settings and choose **Create
    distribution**.

A custom domain needs an ACM certificate in `us-east-1` and an alternate
domain name on the distribution (not covered here).

### 1.4 Set the default root object

Open the distribution. Under **Details**, copy the **Distribution domain
name** (`d111111abcdef8.cloudfront.net`) and the **ARN**
(`arn:aws:cloudfront::111122223333:distribution/EDFDVBD6EXAMPLE`).

On the **General** tab, look at **Default root object** under **Settings**.
If it is empty, choose **Edit**, enter `index.html` without a leading `/` and
choose **Save changes**. Without it, a request for `/` returns an error.

![CloudFront distribution General tab with the name bucket-explorer-distribution and index.html as Default root object](images/06-cloudfront-general-settings.png)

Wait until **Last modified** under **Details** shows a date instead of
**Deploying**.

### 1.5 Check the bucket policy

In the S3 console, open `YOUR-APP-BUCKET` > **Permissions** > **Bucket
policy**. CloudFront added it in step 1.3. It should match this policy,
though the `Sid` may differ:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowCloudFrontServicePrincipalReadOnly",
      "Effect": "Allow",
      "Principal": {
        "Service": "cloudfront.amazonaws.com"
      },
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::YOUR-APP-BUCKET/*",
      "Condition": {
        "StringEquals": {
          "AWS:SourceArn": "arn:aws:cloudfront::111122223333:distribution/EDFDVBD6EXAMPLE"
        }
      }
    }
  ]
}
```

![S3 Bucket policy for YOUR-APP-BUCKET with a statement that allows cloudfront.amazonaws.com s3:GetObject on condition of the distribution ARN](images/07-s3-app-bucket-policy.png)

If the policy is empty, choose **Edit**, paste the policy with your bucket
name and distribution ARN, and choose **Save changes**. Keep the condition.
It limits read access to your distribution.

### 1.6 Checkpoint

1. Open `https://d111111abcdef8.cloudfront.net/`. Bucket Explorer loads with
   Settings open.
2. Under **Authentication**, **Method** shows **Temporary credentials (access
   keys + session token)** and offers nothing else, because `config.json`
   does not exist yet. S3 answers 403 for the missing file, since the
   distribution may read objects but not list the bucket.

   ![Bucket Explorer Settings at https://d111111abcdef8.cloudfront.net/ with Temporary credentials (access keys + session token) as Method](images/08-app-before-config.png)

3. Open `https://YOUR-APP-BUCKET.s3.us-east-1.amazonaws.com/index.html`. S3
   answers `AccessDenied`, because the bucket itself stays private.

## Part 2: Amazon Cognito user pool

With another OIDC provider, register the app there instead, as a public
client with the `callback.html` URL from step 2.1 and the `openid` scope.

### 2.1 Create the user pool and app client

1. Open the Amazon Cognito console in `us-east-1` and choose **User pools** >
   **Create user pool**.
2. Under **Define your application**, choose **Single-page application
   (SPA)**. This creates a public client without a client secret, which the
   app needs because it sends no secret.
3. Under **Name your application**, enter `bucket-explorer`.
4. Under **Options for sign-in identifiers**, select **Email** only. You
   cannot change this after the pool exists.
5. Under **Self-registration**, leave **Enable self-registration** cleared.
   The role in Part 4 trusts every user of this app client, so only the
   users you create should exist.
6. Under **Add a return URL - optional**, enter
   `https://d111111abcdef8.cloudfront.net/callback.html` as the **Return
   URL**. The app sends the `callback.html` next to `index.html` as its
   redirect URI, so register that exact URL.

   ![Cognito Set up resources for your application page with Single-page application (SPA), the name bucket-explorer, Email as sign-in identifier, Enable self-registration cleared and the return URL https://d111111abcdef8.cloudfront.net/callback.html](images/09-cognito-create-app.png)

7. Choose **Create your application**.

The console names the pool itself. The screenshots show that name as
`YOUR-POOL-NAME`.

### 2.2 Copy the client ID

Open **App clients** > `bucket-explorer` and copy the **Client ID**
(`YOUR-CLIENT-ID`). **Client secret** shows `-`.

![App client bucket-explorer with the client ID YOUR-CLIENT-ID and no client secret](images/10-cognito-app-client.png)

### 2.3 Check callback URL, grant type and scopes

On the app client, open the **Login pages** tab and choose **Edit**. On
**Managed login pages**, check:

- **Allowed callback URLs**: `https://d111111abcdef8.cloudfront.net/callback.html`.
- **OAuth 2.0 grant types**: **Authorization code grant** only.
- **OpenID Connect scopes**: **OpenID** is in the list. The app requests only
  `openid`, and Cognito returns no ID token without it.

Leave **Allowed sign-out URLs - optional** as it is. The app never calls
Cognito's logout endpoint. If you changed anything, choose **Save changes**.

![Edit managed login pages configuration with the allowed callback URL https://d111111abcdef8.cloudfront.net/callback.html, Authorization code grant and the OpenID scope](images/11-cognito-login-pages.png)

### 2.4 Check the domain

Open **Branding** > **Domain**. Under **Cognito domain**, **Domain** shows
`https://YOUR-POOL-DOMAIN.auth.us-east-1.amazoncognito.com`. If no domain is
listed, choose **Actions** > **Create Cognito domain**, enter a prefix, pick
a branding version and choose **Create**. The app works with **Managed
login** and with the classic hosted UI.

![User pool Domain page with the Cognito domain https://YOUR-POOL-DOMAIN.auth.us-east-1.amazoncognito.com, Managed login as branding version and Original as issuer type](images/12-cognito-domain.png)

The app's authorize and token URLs are under this domain (Part 6).

### 2.5 Copy the pool ID and the issuer

Open **Overview** and copy the **User pool ID** (`us-east-1_XXXXXXXXX`).
Then open the **OpenID Connect configuration URL** shown there and copy the
`issuer` value exactly. It is one of:

```
https://cognito-idp.us-east-1.amazonaws.com/us-east-1_XXXXXXXXX
https://issuer-cognito-idp.us-east-1.amazonaws.com/us-east-1_XXXXXXXXX
```

The first is the original issuer, the second the updated one. **Issuer
type** on the Domain page (step 2.4) tells you which one the pool uses. The
IAM provider in Part 3 must use the issuer your tokens carry, so copy it
instead of typing it. The rest of this tutorial shows the original form.

![User pool Overview with the user pool ID us-east-1_XXXXXXXXX, the OpenID Connect configuration URL and the token signing key URL](images/13-cognito-overview.png)

### 2.6 Create a test user

1. Open **Users** > **Create user**.
2. Under **Invitation message**, choose **Don't send an invitation**.
3. Under **Email address**, enter `user@example.com` and select **Mark email
   address as verified**.
4. Under **Temporary password**, choose **Set a password** and enter one in
   **Password**.

   ![Create user form with Don't send an invitation, the email address user@example.com marked as verified and Set a password](images/14-cognito-create-user.png)

5. Choose **Create user**.

## Part 3: IAM OIDC identity provider

The IAM documentation says not to create a provider for Amazon Cognito. That
note is about identity pools, which STS trusts as
`cognito-identity.amazonaws.com`. To IAM, a user pool is an ordinary OIDC
issuer, so its tokens need a provider like any other IdP.

### 3.1 Add the provider

1. Open the IAM console and choose **Identity providers** > **Add provider**.
2. Under **Provider type**, choose **OpenID Connect**.
3. For **Provider URL**, enter the `issuer` you copied in step 2.5.
4. For **Audience**, enter `YOUR-CLIENT-ID`.

   ![IAM Add Identity provider form with OpenID Connect, the pool issuer as provider URL and YOUR-CLIENT-ID as audience](images/15-iam-add-provider.png)

5. Choose **Add provider**.

IAM fetches the pool's signing keys and checks their certificate itself, so
there is no thumbprint to enter.

### 3.2 Check the provider

Open the new provider. Under **Summary**, the **ARN** is
`arn:aws:iam::111122223333:oidc-provider/cognito-idp.us-east-1.amazonaws.com/us-east-1_XXXXXXXXX`,
and the **Audiences** tab lists `YOUR-CLIENT-ID`.

![IAM identity provider cognito-idp.us-east-1.amazonaws.com/us-east-1_XXXXXXXXX with its ARN and YOUR-CLIENT-ID under Audiences](images/16-iam-provider-details.png)

## Part 4: IAM role

### 4.1 Choose the trusted entity

1. In IAM, choose **Roles** > **Create role**.
2. Under **Trusted entity type**, choose **Web identity**.
3. For **Identity provider**, choose
   `cognito-idp.us-east-1.amazonaws.com/us-east-1_XXXXXXXXX`.
4. For **Audience**, choose `YOUR-CLIENT-ID`.

   ![IAM Create role, Select trusted entity step with Web identity, the Cognito provider and YOUR-CLIENT-ID as audience](images/17-iam-role-trusted-entity.png)

5. Choose **Next**.

### 4.2 Create the permissions policy

On **Add permissions**, choose **Create policy**. It opens in a new tab.

1. In **Policy editor**, choose **JSON** and paste the policy below, with your
   bucket name.
2. Choose **Next**, enter `bucket-explorer-policy` as the **Policy name** and
   choose **Create policy**.
3. Back in the role tab, refresh the list, select `bucket-explorer-policy` and
   choose **Next**.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "Bucket",
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:GetBucketVersioning", "s3:GetBucketCORS", "s3:GetBucketPolicy"],
      "Resource": "arn:aws:s3:::YOUR-BUCKET"
    },
    {
      "Sid": "Objects",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
      "Resource": "arn:aws:s3:::YOUR-BUCKET/*"
    }
  ]
}
```

![IAM Create policy, Specify permissions step with the policy for YOUR-BUCKET in the Policy editor](images/18-iam-create-policy.png)

Put only the bucket name in the ARN. With the bucket's endpoint host, such
as `YOUR-BUCKET.s3.us-east-1.amazonaws.com`, the policy matches no bucket
and S3 refuses every call.

`s3:GetBucketVersioning` lets the delete dialog tell you whether a delete can
be undone. `s3:GetBucketCORS` and `s3:GetBucketPolicy` fill the Info dialog.
`s3:AbortMultipartUpload` lets a cancelled large upload remove the parts it
already sent.

For read-only access, remove `s3:PutObject`, `s3:DeleteObject` and
`s3:AbortMultipartUpload`.

### 4.3 Name and create the role

On **Name, review, and create**, enter `BucketExplorerUser` as the **Role
name**. Under **Trust policy**, check that the provider and the `:aud`
condition match step 4.4. This page shows the client ID as a one-item list,
and the saved policy stores it as a string. Choose **Create role**.

![IAM Name, review, and create step with the role name BucketExplorerUser and the trust policy for YOUR-CLIENT-ID](images/19-iam-role-review.png)

### 4.4 Check the trust policy

Open **Roles** > `BucketExplorerUser` > **Trust relationships**. It should
read:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::111122223333:oidc-provider/cognito-idp.us-east-1.amazonaws.com/us-east-1_XXXXXXXXX"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "cognito-idp.us-east-1.amazonaws.com/us-east-1_XXXXXXXXX:aud": "YOUR-CLIENT-ID"
        }
      }
    }
  ]
}
```

![BucketExplorerUser Trust relationships tab with the trust policy for the Cognito provider and YOUR-CLIENT-ID](images/20-iam-role-trust.png)

With an updated issuer, both the provider path and the condition key start
with `issuer-cognito-idp.` instead.

The `aud` condition stops tokens issued to other app clients from assuming
the role. Who can sign in is then controlled in the pool (steps 2.1 and
2.6). To limit the role to named users as well, add a second condition on
`cognito-idp.us-east-1.amazonaws.com/us-east-1_XXXXXXXXX:sub` with each user's
`sub` from the pool's **Users** page. You then edit the trust policy for
every new user.

### 4.5 Check the maximum session duration

On the role's **Summary**, **Maximum session duration** is 1 hour by default.
`aws.durationSeconds` in `config.json` must be between 900 and this maximum,
or sign-in fails. For longer sessions, up to 12 hours, choose **Edit** and
raise it.

Copy the role **ARN**: `arn:aws:iam::111122223333:role/BucketExplorerUser`.

![BucketExplorerUser Summary with the role ARN, Maximum session duration 1 hour and bucket-explorer-policy under Permissions policies](images/21-iam-role-session-duration.png)

## Part 5: Bucket CORS

The browser calls S3 directly, so the bucket you browse must allow the app's
origin.

1. In the S3 console, open **General purpose buckets** > `YOUR-BUCKET` >
   **Permissions**.
2. Under **Cross-origin resource sharing (CORS)**, choose **Edit**, paste the
   rule below and choose **Save changes**.

```json
[
  {
    "AllowedOrigins": ["https://d111111abcdef8.cloudfront.net"],
    "AllowedMethods": ["GET", "PUT", "POST", "DELETE", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag", "x-amz-request-id", "x-amz-version-id"],
    "MaxAgeSeconds": 3000
  }
]
```

![S3 Cross-origin resource sharing (CORS) section of YOUR-BUCKET with the saved rule for https://d111111abcdef8.cloudfront.net](images/22-s3-cors.png)

## Part 6: config.json

Create `config.json` on your computer. In a clone of this repository it is
gitignored.

```json
{
  "idp": {
    "authorizeUrl": "https://YOUR-POOL-DOMAIN.auth.us-east-1.amazoncognito.com/oauth2/authorize",
    "tokenUrl":     "https://YOUR-POOL-DOMAIN.auth.us-east-1.amazoncognito.com/oauth2/token",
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

| Key | Value |
|---|---|
| `idp.authorizeUrl`, `idp.tokenUrl` | Your domain from step 2.4 plus `/oauth2/authorize` and `/oauth2/token` |
| `idp.clientId` | The client ID from step 2.2 |
| `aws.region` | The region of `YOUR-BUCKET`. The app selects it in Settings after sign-in |
| `aws.roleArn` | The role ARN from step 4.5 |
| `aws.durationSeconds` | 900 up to the role's maximum session duration (step 4.5) |
| `role-selection` | `false` for single-role mode |

The **Sign in with your identity provider (OIDC)** method appears only when
the file has both an `idp` and an `aws` block. If `aws.roleArn` is missing,
Settings shows a config error instead of trying to sign in.

The file can also set `allow-access-keys`. With `true`, **Method** also lists
**AWS access keys (long-term, not recommended)**. Leave the key out or set it
to `false`. Long-term IAM user access keys are not AWS best practice:
[AWS recommends](https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices.html)
federation and temporary credentials, which this guide sets up.

Upload the file to the root of `YOUR-APP-BUCKET`, next to `index.html`: open
the bucket, choose **Upload** > **Add files**, select `config.json` and choose
**Upload**. The first upload takes effect at once, because CloudFront did not
cache the 403 it got for the missing file.

To change the file later, upload it again, then create an invalidation: open
the distribution, choose **Invalidations** > **Create invalidation**, enter
`/config.json` and choose **Create invalidation**. Otherwise CloudFront can
serve the old copy for up to 24 hours. The first 1,000 invalidation paths
each month are free.

## Part 7: First sign-in

1. Open `https://d111111abcdef8.cloudfront.net/`, or reload it if it is still
   open from the checkpoint.
2. In Settings, under **Authentication**, set **Method** to **Sign in with
   your identity provider (OIDC)** and choose **Sign in**.
3. A popup opens the Cognito sign-in page. Under **Email address**, enter
   `user@example.com` and choose **Next**.

   ![Cognito Sign in page with user@example.com as email address and the Next button](images/23-cognito-sign-in.png)

4. Under **Password**, enter the temporary password and choose **Continue**.
   On the first sign-in, Cognito then asks you to set a new password.

   ![Cognito Enter your password page with the Password field and the Continue button](images/24-cognito-password.png)

5. The popup closes. Settings shows **Signed in · expires** with the expiry
   time of the credentials in UTC, and the button now reads **Sign in
   again**.
6. Under **Bucket**, enter `YOUR-BUCKET`. The check under the field turns
   green and reads **Bucket found in** with the bucket's region.

   ![Bucket Explorer Settings with YOUR-BUCKET found in US East (N. Virginia), Sign in with your identity provider (OIDC) as Method and Signed in · expires](images/25-app-signed-in-settings.png)

7. Choose **Open bucket**.

The bucket opens. The **Session** pill in the top bar counts down the time
the credentials have left.

![Bucket Explorer at https://d111111abcdef8.cloudfront.net/ showing YOUR-BUCKET with the Session countdown pill in the top bar](images/26-app-signed-in.png)

**Sign out** in the app clears the AWS credentials and leaves your Cognito
session in place. While that session lasts, **Sign in** may complete without
asking for the password.

## Test locally (optional)

To run the app from your computer as well, add
`http://localhost:8765/callback.html` to the allowed callback URLs
(step 2.3) and `"http://localhost:8765"` to `AllowedOrigins` (Part 5). Put
the same `config.json` in the repository root, then serve the root on this
computer only:

```bash
python3 -m http.server 8765 --bind 127.0.0.1
# open http://localhost:8765/
```

Sign-in works there without HTTPS because browsers treat `http://localhost`
as a secure context, and Cognito accepts `http` callback URLs only for
`localhost`.

## Troubleshooting

| What you see | Cause | Fix |
|---|---|---|
| `AccessDenied` from CloudFront for every page | The bucket policy is missing or names another distribution, or the origin does not use OAC | Check the bucket policy (step 1.5). On the distribution's **Origins** tab, check that the origin uses origin access control |
| `AccessDenied` for every file, while the bucket policy is right | The origin has an origin path, so CloudFront asks S3 for keys that do not exist | On the **Origins** tab, edit the origin and clear **Origin path** (step 1.3) |
| `AccessDenied` for `https://d111111abcdef8.cloudfront.net/`, while `/index.html` loads | No default root object | Set it to `index.html` (step 1.4) |
| `AccessDenied` for `/index.html`, and the bucket shows a `dist/` folder | The `dist/` folder was uploaded instead of its contents | Upload the contents of `dist/` to the bucket root (step 1.2) |
| No **Sign in with your identity provider (OIDC)** method | `config.json` not found, not valid JSON, or missing the `idp` or `aws` block | Check that the file sits next to `index.html` in `YOUR-APP-BUCKET` and has both blocks, then reload the page |
| A change to `config.json` does not show | CloudFront still serves the cached copy | Create an invalidation for `/config.json` (Part 6) |
| `OIDC config error: "aws.roleArn" is required` | `aws.roleArn` missing | Add the role ARN (step 4.5) |
| `Popup blocked by browser` | The browser blocked the sign-in popup | Allow popups for the app's site |
| Cognito error page with `redirect_mismatch` | The callback URL is not registered exactly | Add the exact `callback.html` URL, scheme, host and path included (step 2.3) |
| `unauthorized_client` | The app client does not allow the authorization code grant | Turn on **Authorization code grant** (step 2.3) |
| `Failed to fetch` right after the popup closes | The browser could not complete the token request | Check that `idp.tokenUrl` is your domain plus `/oauth2/token` |
| `Token response did not include an id_token` | `openid` is not allowed on the app client or missing from `idp.scope` | Add **OpenID** to the scopes (step 2.3) and keep `"scope": "openid"` |
| An STS error about the identity provider or the token audience (`InvalidIdentityToken`) | The provider URL is not the token's issuer (original or updated issuer), or the provider lacks the client ID as audience | Recreate the provider with the `issuer` from step 2.5; check **Audiences** (step 3.2) |
| `Not authorized to perform sts:AssumeRoleWithWebIdentity` | The trust policy names another provider or client ID | Compare the trust policy with step 4.4 |
| An error about `DurationSeconds` | `aws.durationSeconds` is above the role's maximum or below 900 | Lower it, or raise the maximum (step 4.5) |
| Bucket check is red: "Can't reach this bucket" | Bucket CORS does not allow this origin, the bucket is in another region, or the name is wrong | Check the CORS rule (Part 5), `aws.region` and the name |
| Bucket check is amber ("credentials were refused"), or `AccessDenied` later | The permissions policy does not cover this bucket or action | Check the bucket name and actions in the policy (step 4.2) |

## Clean up

Delete the distribution before its bucket.

1. In the CloudFront console, cancel the distribution's Free plan. A Free
   plan is cancelled at once. Then choose **Disable**, wait until **Last
   modified** shows a new date, and choose **Delete**.
2. Under **Origin access**, delete the origin access control the distribution
   used.
3. In the AWS WAF console, delete the web ACL created with the distribution if
   it is still listed. Once the plan is cancelled, its resources move to
   pay-as-you-go pricing.
4. In the S3 console, empty and delete `YOUR-APP-BUCKET`, and remove the CORS
   rule from `YOUR-BUCKET`.
5. Delete the role `BucketExplorerUser`, the policy `bucket-explorer-policy`,
   the IAM identity provider and the user pool.
