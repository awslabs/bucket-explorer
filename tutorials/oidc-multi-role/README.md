# OIDC multi role

These steps set up the role picker of Bucket Explorer
(`role-selection: true`) in the AWS console. Users sign in with an Amazon
Cognito user pool, as in [OIDC single role](../oidc-single-role/README.md).
The app then reads the roles a user may use from the ID token, shows them in
a **Role** dropdown, and gets temporary credentials for the chosen role from
a Cognito identity pool.
Each user pool group grants one IAM role, and a user in two groups can switch
between two roles without signing in again.

This guide uses local users, which you create in the user pool itself. Any
other identity provider can take part through the user pool: you add it to
the pool as a federated OIDC or SAML provider, the pool still issues the
token, and Parts 3 to 9 stay the same. Federated users are not in your groups
at first, so you add them to groups after their first sign-in, or let the
Lambda function map the provider's claims to roles, as
[Optional: Entra ID users](#optional-entra-id-users) does for Microsoft Entra
ID app roles or groups.

You create:

1. A Cognito identity pool. It checks the role a user picks against the
   token and hands out credentials for it.
2. Two IAM roles, `BucketExplorerReadOnly` and `BucketExplorerReadWrite`,
   with one permissions policy each for reading and writing one bucket.
3. Two user pool groups, `read-only` and `read-write`. Each one grants one
   role, and the test user joins both.
4. A Lambda function, `bucket-explorer-role-mapper`. It runs before Cognito
   issues a token and adds the `roles` claim the app reads.
5. A `config.json` that points the app at the identity pool.

The hosting, the user pool, the app client and the bucket CORS rule are the
ones from the single-role guide.

## Before you start

You need:

- An AWS account where you can create Cognito identity pools, IAM roles and
  policies, Lambda functions and user pool groups.
- The bucket you want to browse.

### If you did the whole single-role guide

Delete these single-role resources before you start:

1. In IAM, delete the role `BucketExplorerUser`.
2. Delete the IAM identity provider
   `cognito-idp.us-east-1.amazonaws.com/us-east-1_XXXXXXXXX`. With an updated
   issuer (single-role step 2.5), its name starts with `issuer-cognito-idp.`
   instead.
3. Delete the policy `bucket-explorer-policy`.

`BucketExplorerUser` trusts every ID token for `YOUR-CLIENT-ID`, and the
identity pool in this guide uses that same app client. Any user of the pool,
in a group or not, could still call STS with their ID token and get the
read-write role outside the app. The groups would then no longer limit
access.

To keep single-role access for some users, keep the three resources and pin
the role's trust policy to those users' `sub` values, as described at the end
of single-role
[step 4.4](../oidc-single-role/README.md#44-check-the-trust-policy). You
then edit that trust policy for each new user.

### Placeholders

The examples and screenshots use the placeholders of the single-role guide
(`us-east-1`, `111122223333`, `YOUR-APP-BUCKET`,
`d111111abcdef8.cloudfront.net`, `EDFDVBD6EXAMPLE`, `YOUR-POOL-NAME`,
`YOUR-POOL-DOMAIN`, `YOUR-CLIENT-ID`, `us-east-1_XXXXXXXXX`, `YOUR-BUCKET`,
`user@example.com`) and these new ones. Replace each one with your own
value.

| Placeholder | What it is | Where you get it |
|---|---|---|
| `bucket-explorer` | Identity pool name | Step 3.4 |
| `us-east-1:00000000-0000-0000-0000-000000000000` | Identity pool ID | Step 3.5 |
| `BucketExplorerReadOnly`, `BucketExplorerReadWrite` | IAM roles | Steps 3.2 and 4.5 |
| `bucket-explorer-read-policy`, `bucket-explorer-write-policy` | Permissions policies | Steps 4.1 and 4.2 |
| `read-only`, `read-write` | User pool groups | Part 5 |
| `bucket-explorer-role-mapper` | Lambda function | Step 6.1 |
| `bucket-explorer-role-mapper-role-EXAMPLE` | The function's execution role. The console adds a random suffix | Step 6.1 |
| `YOUR-ENTRA-CLIENT-ID` | Application (client) ID of the Entra app registration `bucket-explorer` | [Entra ID setup](entra-id.md#step-1-register-the-application) |
| `YOUR-TENANT-ID` | Entra ID tenant ID | [Entra ID setup](entra-id.md#step-1-register-the-application) |
| `11111111-2222-3333-4444-555555555555`, `22222222-2222-2222-2222-222222222222` | Entra ID group object IDs, with groups only | [Entra ID setup](entra-id.md#step-5-add-the-groups-claim-and-the-groups) |

The identity pool and the app client are both named `bucket-explorer`. They
are different resources in different parts of the Cognito console.

## Parts 1 and 2: Hosting and user pool

Do [Part 1](../oidc-single-role/README.md#part-1-host-the-app) and
[Part 2](../oidc-single-role/README.md#part-2-amazon-cognito-user-pool) of the
single-role guide, then continue here with Part 3. Step numbers such as 2.5
mean the same step on both pages.

- Leave self-registration off (single-role step 2.1). Only users you add to a
  group get a role.
- Keep the `issuer` from single-role step 2.5. Without `https://`, it is
  `aws.loginProviderKey` in Part 8.

## Part 3: Identity pool

The identity pool checks each request against the ID token. It hands out a
role only when the role is in the token's `cognito:roles` claim, which lists
the roles of the user's groups. The app always names the role the user
picked, so the picker is a convenience and the identity pool is the check.

Create the pool first. Its wizard creates the role `BucketExplorerReadOnly`
with a trust policy that names the new pool. Before the pool exists, there is
no pool ID to put in a trust policy.

### 3.1 Configure the trust

1. Open the Amazon Cognito console in `us-east-1` and choose **Identity
   pools** > **Create identity pool**.
2. Under **User access**, select **Authenticated access** only. Leave
   **Guest access** cleared.
3. Under **Authenticated identity sources**, select **Amazon Cognito user
   pool**.

   ![Configure identity pool trust step with Authenticated access selected, Guest access cleared and Amazon Cognito user pool as identity source](images/01-cognito-identity-pool-trust.png)

4. Choose **Next**.

### 3.2 Create the default role

1. Under **IAM permissions**, choose **Create default role**.
2. For **Role name**, enter `BucketExplorerReadOnly`.

   ![Configure permissions step with Create default role and the role name BucketExplorerReadOnly](images/02-cognito-identity-pool-permissions.png)

3. Choose **Next**.

The wizard requires a default role. This guide uses the read-only role, which
is also the `read-only` group's role (Part 5). With the settings in step
3.3, the pool never hands out the default role on its own. The wizard gives
the role some basic permissions, which you replace in step 4.3. The wizard
puts the role under the path `service-role/`, so its ARN is
`arn:aws:iam::111122223333:role/service-role/BucketExplorerReadOnly`.

### 3.3 Connect the user pool

1. Under **User pool details**, choose `us-east-1_XXXXXXXXX` (the user pool
   `YOUR-POOL-NAME`) as **User pool ID** and `YOUR-CLIENT-ID` (the app client
   `bucket-explorer`) as **App client ID**.
2. Under **Role settings** > **Role selection**, choose **Choose role with
   preferred_role claim in tokens**.
3. Under **Role resolution**, choose **Deny request**.
4. Under **Attributes for access control**, leave **Claim mapping** on
   **Inactive**.

   ![Connect identity providers step with the user pool ID and app client ID, Choose role with preferred_role claim in tokens, Deny request and Claim mapping Inactive](images/03-cognito-identity-pool-provider.png)

5. Choose **Next**.

**Deny request** refuses a user who is in no group. With **Use default
authenticated role**, every such user would get `BucketExplorerReadOnly`.

### 3.4 Name the pool

1. Under **Identity pool name**, for **Name**, enter `bucket-explorer`.
2. Under **Basic (classic) authentication**, leave **Activate basic flow**
   cleared, as AWS recommends for a new pool. With the role settings of step
   3.3, the pool refuses the basic flow anyway.

   ![Configure properties step with the identity pool name bucket-explorer and Activate basic flow cleared](images/04-cognito-identity-pool-properties.png)

3. Choose **Next**, check the summary and choose **Create identity pool**.

### 3.5 Copy the identity pool ID

The pool opens on its **User access** tab. Copy the **Identity pool ID**
(`us-east-1:00000000-0000-0000-0000-000000000000`). Check that the
**Authenticated role** under **Authenticated access** is
`service-role/BucketExplorerReadOnly` and that the user pool is listed under
**Identity providers**.

![Identity pool bucket-explorer with the identity pool ID us-east-1:00000000-0000-0000-0000-000000000000, the authenticated role service-role/BucketExplorerReadOnly and the user pool as identity provider](images/05-cognito-identity-pool-overview.png)

### 3.6 Turn on the server-side token check

On the **User access** tab, choose the user pool provider and choose
**Edit**. Turn on the server-side token check and choose **Save changes**.
With the check on, the pool asks the user pool on each request whether the
user was signed out or deleted. Without it, such a user keeps getting
credentials until the ID token expires, which is 60 minutes by default.

## Part 4: IAM roles

### 4.1 Create the read policy

1. In the IAM console, choose **Policies** > **Create policy**.
2. In **Policy editor**, choose **JSON** and paste the policy below, with your
   bucket name.
3. Choose **Next**, enter `bucket-explorer-read-policy` as the **Policy name**
   and choose **Create policy**.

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
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::YOUR-BUCKET/*"
    }
  ]
}
```

![IAM Create policy, Specify permissions step with the read policy for YOUR-BUCKET in the Policy editor](images/06-iam-create-read-policy.png)

Put only the bucket name in the ARN. With the bucket's endpoint host, such
as `YOUR-BUCKET.s3.us-east-1.amazonaws.com`, the policy matches no bucket
and S3 refuses every call.

### 4.2 Create the write policy

Create a second policy the same way, named `bucket-explorer-write-policy`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "Objects",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
      "Resource": "arn:aws:s3:::YOUR-BUCKET/*"
    }
  ]
}
```

The read-write role gets both policies, so the write policy holds only what
reading lacks.

### 4.3 Finish the read-only role

1. Open **Roles** > `BucketExplorerReadOnly` > **Permissions**.
2. Choose **Add permissions** > **Attach policies**, select
   `bucket-explorer-read-policy` and choose **Add permissions**.
3. Remove the policy the identity pool wizard attached in step 3.2: select
   it and choose **Remove**.

![BucketExplorerReadOnly Permissions tab with bucket-explorer-read-policy as the only permissions policy](images/07-iam-read-only-role-permissions.png)

The app does not need the wizard's policy. The identity pool calls the app
makes are authorized by the ID token, not by IAM.

### 4.4 Check the read-only role's trust policy

Open the **Trust relationships** tab. It should read:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "cognito-identity.amazonaws.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "cognito-identity.amazonaws.com:aud": "us-east-1:00000000-0000-0000-0000-000000000000"
        },
        "ForAnyValue:StringLike": {
          "cognito-identity.amazonaws.com:amr": "authenticated"
        }
      }
    }
  ]
}
```

![BucketExplorerReadOnly Trust relationships tab with the trust policy for cognito-identity.amazonaws.com and the identity pool ID](images/08-iam-read-only-role-trust.png)

The `aud` condition limits the role to your identity pool. The `amr`
condition keeps guest identities out if guest access is ever turned on. The
console may add a `Sid`; that does not matter. If a condition is missing,
choose **Edit trust policy**, paste the policy above with your identity pool
ID and choose **Update policy**.

### 4.5 Create the read-write role

1. Choose **Roles** > **Create role**.
2. Under **Trusted entity type**, choose **Web identity**.
3. For **Identity provider**, choose **Amazon Cognito**.
4. For **Identity Pool ID**, enter
   `us-east-1:00000000-0000-0000-0000-000000000000`.

   ![IAM Create role, Select trusted entity step with Web identity, Amazon Cognito and the identity pool ID](images/09-iam-read-write-trusted-entity.png)

5. Choose **Next**. On **Add permissions**, select
   `bucket-explorer-read-policy` and `bucket-explorer-write-policy` and choose
   **Next**.

### 4.6 Name and create the read-write role

On **Name, review, and create**, enter `BucketExplorerReadWrite` as the
**Role name**. Check that both policies are listed and that the trust policy
names `cognito-identity.amazonaws.com` and your identity pool ID. Choose
**Create role**.

![IAM Name, review, and create step with the role name BucketExplorerReadWrite and the trust policy for the identity pool](images/10-iam-read-write-review.png)

### 4.7 Check the read-write role's trust policy

Open **Roles** > `BucketExplorerReadWrite` > **Trust relationships**. It
should read the same as in step 4.4. If the `amr` condition is missing,
choose **Edit trust policy**, paste the policy from step 4.4 and choose
**Update policy**.

## Part 5: User pool groups

### 5.1 Create the read-only group

1. In the Cognito console, open **User pools** > `YOUR-POOL-NAME` > **Groups**
   and choose **Create a group**.
2. For **Group name**, enter `read-only`.
3. For **Precedence**, enter `1`.
4. Under **IAM permissions**, choose `BucketExplorerReadOnly`.

   ![Create group form with the group name read-only, precedence 1 and the IAM role BucketExplorerReadOnly](images/11-cognito-create-group.png)

5. Choose **Create group**.

### 5.2 Create the read-write group

Create a second group the same way: `read-write`, **Precedence** `2`, **IAM
permissions** `BucketExplorerReadWrite`.

Keep the two precedence values different. A user in both groups then gets
the role of the lower value, `BucketExplorerReadOnly`, as the preferred
role, and the app starts on it. With equal values, Cognito sets no preferred
role and the app starts on the first role in the list.

### 5.3 Add the test user to both groups

1. Open the group `read-only` and add `user@example.com` to it.
2. Do the same in `read-write`.

![Groups list of the user pool with read-only and read-write and their precedence](images/12-cognito-groups.png)

A user who is only in `read-only` sees one role in the picker and cannot
switch. Removing a user from a group takes effect at their next sign-in. The
token in the app's memory and the credentials it got keep the old roles for
up to one hour.

## Part 6: The roles claim

Cognito puts the group roles into the `cognito:roles` claim. The app does not
read that claim. It reads a `roles` claim with a label and an ARN for each
role, which a pre token generation trigger has to add.

### 6.1 Create the function

1. Open the **Event Functions** page of the Lambda console in `us-east-1` and
   choose **Create Event Function**.
2. Choose **Author from scratch**.
3. For **Function name**, enter `bucket-explorer-role-mapper`.
4. Under **Runtime source**, keep **AWS-managed runtimes**.
5. For **Runtime**, choose **Python 3.15**.
6. Leave **Architecture** on **x86_64**.
7. Under **Permissions**, keep the default: Lambda creates an execution role
   with permissions to upload logs to Amazon CloudWatch Logs. Do not choose
   **Custom execution role** under **Additional settings**.

   ![Lambda Create Event Function page with Author from scratch, the name bucket-explorer-role-mapper, AWS-managed runtimes, Python 3.15 and the default permissions](images/13-lambda-create-function.png)

8. Choose **Create Event Function**.

The function must be in the user pool's region. The console names the
execution role `bucket-explorer-role-mapper-role-EXAMPLE`, with a random
suffix in place of `EXAMPLE`.

### 6.2 Add the code

On the **Code** tab, open `lambda_function.py`, replace its contents with the
code below and, in the **DEPLOY** section, choose **Deploy**.

```python
import base64, contextlib, hashlib, hmac, json, os, re, signal, time
import boto3
from botocore.config import Config

ATTRIBUTE = "custom:idp_roles"
ENTRA_PROVIDER = "EntraID"
KEY_NAME = "/bucket-explorer/signing-key"
ROLE_SOURCE = os.environ.get("ROLE_SOURCE", "").lower()
ROLE_CLAIM_FORMAT = os.environ.get("ROLE_CLAIM_FORMAT", "guid").lower()
SSM_GUID_PREFIX = os.environ.get("SSM_GUID_PREFIX", "/bucket-explorer/guid-to-name").rstrip("/")
SSM_NAME_PREFIX = os.environ.get("SSM_NAME_PREFIX", "/bucket-explorer/name-to-arn").rstrip("/")
# Cognito waits only 5 s for the trigger, and botocore's default timeouts are 60 s.
CONFIG = Config(connect_timeout=0.5, read_timeout=1, retries={"total_max_attempts": 1})
# read_timeout bounds each socket read, not a call, so all reads share one deadline inside the 5 s.
DEADLINE = 3.0
# Nine IDs and the key fit one GetParameters call, which takes at most ten names.
MAX_IDS = 9
VALID_ID = re.compile(r"[A-Za-z0-9_.-]{1,128}")
_ssm = None
_cache = {}


class Rejected(Exception):
    pass


def _expired(signum, frame):
    raise Rejected("Deadline")


@contextlib.contextmanager
def _deadline():
    try:
        previous = signal.signal(signal.SIGALRM, _expired)
    except (ValueError, OSError):
        # signal works only on the main thread; without a deadline the reads do not start.
        raise Rejected("NoDeadline")
    try:
        signal.setitimer(signal.ITIMER_REAL, DEADLINE)
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def _client():
    global _ssm
    if _ssm is None:
        _ssm = boto3.client("ssm", config=CONFIG)
    return _ssm


def _code(err):
    # botocore wraps an exception raised mid-request, such as the deadline's, in HTTPClientError.
    err = err.__context__ if isinstance(err.__context__, Rejected) else err
    # Some botocore errors, such as ReadTimeoutError, set response to None.
    error = (getattr(err, "response", None) or {}).get("Error") or {}
    return error.get("Code") or (str(err) if isinstance(err, Rejected) else type(err).__name__)


def _entra_entries(attrs):
    try:
        ids = attrs.get("identities") or "[]"
        ids = json.loads(ids) if isinstance(ids, str) else ids
        return [i for i in ids if isinstance(i, dict) and i.get("providerName") == ENTRA_PROVIDER]
    except (ValueError, TypeError):
        return []


def _parse(raw):
    if isinstance(raw, list):
        return list(dict.fromkeys(v for v in raw if isinstance(v, str) and v))
    try:
        values = json.loads(raw)
        if isinstance(values, list):
            return list(dict.fromkeys(v for v in values if isinstance(v, str) and v))
    except (ValueError, TypeError):
        pass
    raw = str(raw or "").strip()
    raw = raw[1:] if raw.startswith("[") else raw
    raw = raw[:-1] if raw.endswith("]") else raw
    return list(dict.fromkeys(v.strip().strip('"') for v in raw.split(",") if v.strip().strip('"')))


def _lookup(names, ttl):
    now = time.time()
    stale = [n for n in dict.fromkeys(names) if _cache.get(n, (0, None))[0] <= now]
    if stale:
        resp = _client().get_parameters(Names=stale, WithDecryption=True)
        found = {p["Name"]: p["Value"] for p in resp.get("Parameters", [])}
        for n in stale:
            _cache[n] = (now + ttl, found.get(n))
    return {n: _cache[n][1] for n in names if _cache[n][1]}


def _key(found):
    key = found.get(KEY_NAME) or ""
    if len(key) < 32:
        raise Rejected("NoSigningKey")
    return key


def _user_id(user, sub):
    # AWS documents EntraID_<sub> here, but a live event had the bare sub, which identities keeps too.
    head, rest = user[:len(ENTRA_PROVIDER) + 1], user[len(ENTRA_PROVIDER) + 1:]
    if sub and head.lower() == (ENTRA_PROVIDER + "_").lower() and rest.lower() == sub.lower():
        return rest
    if not sub or user.lower() != sub.lower():
        print("User name is neither sub nor the provider name and sub: signed as it is")
    return user


def _mac(key, user, ids, expiry):
    # JSON keeps the user ID, the IDs and the expiry apart, so no two inputs sign the same bytes.
    # The ID is lower-cased because the inbound user name can be, while identities keeps Entra's case.
    message = json.dumps(["v1", user.lower(), ids, expiry], separators=(",", ":")).encode()
    digest = hmac.new(key.encode(), message, hashlib.sha256).digest()
    return base64.urlsafe_b64encode(digest).decode().rstrip("=")


def _sign(event):
    request = event["request"]
    if ROLE_SOURCE != "ssm" or request.get("providerName") != ENTRA_PROVIDER:
        return {}
    try:
        attributes = request.get("attributes") or {}
        claims = {**(attributes.get("userInfo") or {}), **(attributes.get("idToken") or {})}
        if not claims:
            return {}
        user = _user_id(event["userName"], str(claims.get("sub") or ""))
        # Group IDs come in groups, app role Values in roles; neither is passed on.
        groups, roles = claims.pop("groups", None), claims.pop("roles", None)
        raw = groups if ROLE_CLAIM_FORMAT == "guid" else roles
        ids = [v for v in _parse(raw) if VALID_ID.fullmatch(v)][:MAX_IDS]
        # The response maps strings to strings, and ID token claims can be numbers or lists.
        claims = {k: v if isinstance(v, str) else json.dumps(v, separators=(",", ":"))
                  for k, v in claims.items() if v is not None}
        ttl = int(os.environ.get("ROLE_MAP_TTL", "300"))
        with _deadline():
            key = _key(_lookup([KEY_NAME], ttl))
        expiry = int(time.time()) + 3600
        mac = _mac(key, user, ids, expiry)
        claims[ATTRIBUTE] = "v1:%d:%s:%s" % (expiry, ",".join(ids), mac)
        return claims
    except Exception as err:
        print("Entra roles not signed: " + _code(err))
        return {}


def _entra_roles(event):
    attrs = event["request"].get("userAttributes") or {}
    # Only a managed login sign-in follows a sign-in at Entra, so other sources ignore the value.
    if ROLE_SOURCE != "ssm" or event.get("triggerSource") != "TokenGeneration_HostedAuth":
        return []
    entries = _entra_entries(attrs)
    if not entries:
        return []
    try:
        # Only Entra's own pool user is named EntraID_<userId>: a linked local user can sign in without Entra.
        users = [i["userId"] for i in entries if isinstance(i.get("userId"), str)
                 and (ENTRA_PROVIDER + "_" + i["userId"]).lower() == event["userName"].lower()]
        if len(users) != 1:
            raise Rejected("SeveralProviderEntries" if users else "NotProviderProfile")
        ttl = int(os.environ.get("ROLE_MAP_TTL", "300"))
        parts = (attrs.get(ATTRIBUTE) or "").split(":")
        if parts == [""]:
            raise Rejected("NoSignedValue")
        ids = parts[2].split(",") if len(parts) == 4 and parts[2] else []
        if (len(parts) != 4 or parts[0] != "v1" or not parts[1].isdigit() or len(ids) > MAX_IDS
                or not all(VALID_ID.fullmatch(v) for v in ids)):
            raise Rejected("MalformedValue")
        expiry = int(parts[1])
        if expiry <= time.time():
            raise Rejected("ExpiredValue")
        prefix = SSM_GUID_PREFIX if ROLE_CLAIM_FORMAT == "guid" else SSM_NAME_PREFIX
        with _deadline():
            found = _lookup([KEY_NAME] + [prefix + "/" + v for v in ids], ttl)
            if not hmac.compare_digest(parts[3], _mac(_key(found), users[0], ids, expiry)):
                raise Rejected("BadSignature")
            if not ids:
                raise Rejected("EmptyValue")
            names = ids
            if ROLE_CLAIM_FORMAT == "guid":
                names = [found[prefix + "/" + v] for v in ids if prefix + "/" + v in found]
                names = list(dict.fromkeys(names))
            to_arn = _lookup([SSM_NAME_PREFIX + "/" + n for n in names], ttl) if names else {}
    except Exception as err:
        print("No Entra roles: " + _code(err))
        return []
    arns = [(n, to_arn.get(SSM_NAME_PREFIX + "/" + n) or "") for n in names]
    return [{"role": n, "arn": arn} for n, arn in arns if arn.startswith("arn:")]


def lambda_handler(event, context):
    if event.get("triggerSource") == "InboundFederation_ExternalProvider":
        event["response"] = {"userAttributesToMap": _sign(event)}
        return event
    groups = event["request"].get("groupConfiguration") or {}
    group_arns = groups.get("iamRolesToOverride") or []
    roles = [{"role": arn.split("/")[-1], "arn": arn} for arn in group_arns]
    for r in _entra_roles(event):
        if r["arn"] not in [x["arn"] for x in roles]:
            roles.append(r)
    override = groups
    if len(roles) > len(group_arns):
        override = {
            "groupsToOverride": groups.get("groupsToOverride") or [],
            "iamRolesToOverride": [r["arn"] for r in roles],
            "preferredRole": groups.get("preferredRole") if group_arns else roles[0]["arn"],
        }
    # cognito:roles must list every ARN in "roles": the identity pool checks the picked role against it.
    event["response"] = {"claimsOverrideDetails": {
        "claimsToAddOrOverride": {"roles": json.dumps(roles, separators=(",", ":"))},
        "groupOverrideDetails": override,
    }}
    return event
```

![Lambda Code tab of bucket-explorer-role-mapper with the function code in lambda_function.py](images/14-lambda-code.png)

For local users the function copies each group role into `roles`, labelled
with the role name, and returns the groups unchanged. Without environment
variables it does nothing else and makes no AWS call. The rest of the code is
for [Optional: Entra ID users](#optional-entra-id-users).

### 6.3 Set the timeout

On the **Configuration** tab, choose **General configuration** > **Edit**, set
**Timeout** to `5` seconds and choose **Save**. Cognito waits 5 seconds for
the function, and the console default is 3 seconds.

### 6.4 Test the function

On the **Test** tab, create a test event with the JSON below and choose
**Test**.

```json
{
  "version": "1",
  "triggerSource": "TokenGeneration_HostedAuth",
  "region": "us-east-1",
  "userPoolId": "us-east-1_XXXXXXXXX",
  "userName": "user@example.com",
  "request": {
    "userAttributes": {},
    "groupConfiguration": {
      "groupsToOverride": ["read-only", "read-write"],
      "iamRolesToOverride": [
        "arn:aws:iam::111122223333:role/service-role/BucketExplorerReadOnly",
        "arn:aws:iam::111122223333:role/BucketExplorerReadWrite"
      ],
      "preferredRole": "arn:aws:iam::111122223333:role/service-role/BucketExplorerReadOnly"
    }
  },
  "response": {}
}
```

The result shows `claimsOverrideDetails` with a `roles` string that lists
`BucketExplorerReadOnly` and `BucketExplorerReadWrite`, and
`groupOverrideDetails` equal to the `groupConfiguration` of the event.

### 6.5 Add the trigger

1. In the Cognito console, open `YOUR-POOL-NAME` > **Extensions** and choose
   **Add Lambda trigger**.
2. Under **Trigger type**, choose **Authentication**. Under
   **Authentication**, choose **Pre token generation trigger**.
3. Under **Trigger event version**, choose **Basic features**.
4. Under **Assign Lambda function**, choose `bucket-explorer-role-mapper`.

   ![Add Lambda trigger page with Authentication, Pre token generation trigger, Basic features and the function bucket-explorer-role-mapper](images/15-cognito-pre-token-trigger.png)

5. Choose **Save changes**.

The console also gives the user pool permission to call the function. On the
function's **Configuration** > **Permissions** tab, under **Resource-based
policy statements**, the statement names your user pool's ARN. The change can
take up to 70 seconds to reach every sign-in.

### Optional: Entra ID users

This part is work in progress. The [Entra ID setup](entra-id.md) page has no
screenshots yet.

Skip this part if your users are local users only. It lets users who sign in
through Microsoft Entra ID get roles from Entra, in one of two ways:

- With app roles, Entra sends the Value of each app role assigned to the
  user in the `roles` claim. This guide uses app roles.
- With groups, Entra sends the object IDs of the user's groups that are
  assigned to the app in the `groups` claim.

One deployment uses one of them, chosen by `ROLE_CLAIM_FORMAT` (step E.5).
Where the steps differ, app roles come first and groups second.

At each sign-in at Entra, the same function runs as Cognito's inbound
federation trigger: it signs the Values or IDs, with an expiry one hour
ahead, and Cognito stores the signed value in a custom attribute. When
Cognito issues the token, the function checks the signature and the expiry,
then looks up a role ARN for each value in Parameter Store. An app role
Value is the label in the app's picker. A group ID is first mapped to a
friendly name, which is the label.

Read why the value is signed before you start, because step E.1 cannot be
undone. A user can change some of their own attributes with an access token
that has the scope `aws.cognito.signin.user.admin`, and
[AWS says](https://docs.aws.amazon.com/cognito/latest/developerguide/federation-endpoints-oauth-grants.html)
the Cognito user pools API issues access tokens only with that scope. The app
client must be allowed to write `custom:idp_roles` (step E.3), so a user may
be able to write their own value, for example after a token refresh through
the API. A value the user writes has no valid signature, and the function
ignores it. A user can put back a value the function signed for them earlier,
but only until that value expires, at most one hour after their sign-in at
Entra. That is the same bound as a sign-in with the managed login cookie
(step E.7).

The signature protects the value only as far as the key and the function do.
Whoever can read the signing key, or can invoke `bucket-explorer-role-mapper`,
can sign a value for any user and any app role or group.
`lambda:InvokeFunction` on the function is such a grant, and so is the
console's **Test** tab. Before you start, check who in the account holds
either one (steps E.4 and E.6).

Set up the Entra side first, in the Microsoft Entra admin center, as
[Entra ID setup](entra-id.md) describes. It hands over:

- the Application (client) ID `YOUR-ENTRA-CLIENT-ID`, the tenant ID
  `YOUR-TENANT-ID` and the client secret's value, for step E.2;
- with app roles, the Values `BucketExplorerReadOnly` and
  `BucketExplorerReadWrite`, for steps E.4 and E.5;
- with groups, the object IDs of the groups `bucket-explorer-read-only` and
  `bucket-explorer-read-write`, for steps E.4 and E.5.

The Entra side needs the redirect URI
`https://YOUR-POOL-DOMAIN.auth.us-east-1.amazoncognito.com/oauth2/idpresponse`
from this guide.

The function uses the value only for users whose `identities` name the
provider `EntraID` and whose user name is `EntraID_` and their ID at Entra,
only when the token comes from a managed login sign-in, and only when the
signature matches the user's ID at Entra (Entra's `sub` claim), the values
and the expiry.
If the value is missing, changed or expired, or the function cannot check it,
the user gets no Entra role, the function writes one line to its log, and
Cognito still issues the token.

#### E.1 Add the custom attribute

1. In the Cognito console, open `YOUR-POOL-NAME` > **Sign-up** and, under
   **Custom attributes**, choose **Add custom attributes**.
2. For **Name**, enter `idp_roles`. For **Type**, choose **String**. For
   **Max**, enter `2048`. Select **Mutable**.
3. Choose **Save changes**.

![Sign-up page of the user pool with custom:idp_roles under Custom attributes, type String, max value 2048 and mutable](images/15a-cognito-custom-attribute.png)

The attribute holds the signed value: at most 9 app role Values or group IDs,
the expiry and the signature, at most 1,218 characters. You cannot rename or
delete a custom attribute later, or change its settings. It stays until you
delete the user pool.

#### E.2 Add Entra ID as identity provider

1. Open **Social and external providers** and choose **Add identity
   provider** > **OpenID Connect (OIDC)**.
2. For **Provider name**, enter `EntraID`. The function looks for this name.
3. As the client ID, enter the Entra application ID `YOUR-ENTRA-CLIENT-ID`,
   and as the client secret, the secret's value. For **Authorized scopes**,
   enter `openid email`. For **Issuer URL**, enter
   `https://login.microsoftonline.com/YOUR-TENANT-ID/v2.0`.
4. In the attribute mapping, map the user pool attribute `email` to the OIDC
   attribute `email`, and any other attribute your pool requires. Add the
   user pool attribute `custom:idp_roles` with the OIDC attribute
   `custom:idp_roles`.
5. Choose **Add identity provider**.

The issuer holds your tenant ID, never `common` or `organizations`. Entra's
tokens carry the tenant ID in their issuer, and Cognito compares that issuer
with this URL.

These are the scopes Cognito asks Entra for. Entra sends a member user's
`email` claim only with the `email` scope or optional claim, and only if the
account has an email address. Add `profile` only if you map an attribute that
needs it, such as `name`. Every scope here needs admin consent in Entra,
because an app that requires assignment allows no user consent: if you add
`profile`, add it in
[Entra ID setup](entra-id.md#step-6-grant-admin-consent) too. The app client
keeps **OpenID** as its only scope (step E.3).

Anyone allowed `cognito-idp:DescribeIdentityProvider` on the pool can read
the client secret, and AWS's `ReadOnlyAccess` policy allows that.

A user pool attribute has one source in a provider's attribute mapping. If
the pool already maps `custom:idp_roles` from another claim, such as `roles`
or `groups`, item 4 replaces that mapping.

Do not map Entra's `groups` or `roles` claim. The function reads the one
that `ROLE_CLAIM_FORMAT` selects at sign-in, passes neither on, and returns
the signed value under the name `custom:idp_roles`. AWS does not say whether
Cognito stores that name directly or through this mapping, so the mapping
makes it land either way.

#### E.3 Set up the app client

Open **App clients** > `bucket-explorer`.

1. On the **Login pages** tab, choose **Edit**. Under **Identity
   providers**, select `EntraID` and keep **Cognito user pool**. Under
   **OpenID Connect scopes**, keep **OpenID** only. Choose **Save changes**.
2. On the **App client information** panel, choose **Edit**. Under
   **Authentication flows**, keep only **Get new user tokens from existing
   authenticated sessions (ALLOW_REFRESH_TOKEN_AUTH)**. Choose **Save
   changes**.
3. On the **Attribute permissions** tab, choose **Edit**, select **Write** for
   `custom:idp_roles` and choose **Save changes**. Cognito stores a mapped
   attribute only if this app client may write it.

   ![Attribute permissions tab of the app client with Read and Write for custom:idp_roles (mutable)](images/15b-cognito-attribute-permissions.png)

The app signs in only through managed login, so it needs no other
authentication flow, and the access token it gets has only the **OpenID**
scope. Token refresh stays on (item 2), and a refresh through the Cognito API
may give a token that can change `custom:idp_roles`. The signature makes such
a value useless (see the start of this part). No other app client of this
pool may write `custom:idp_roles`.

#### E.4 Create the parameters

In the AWS Systems Manager console, choose **Parameter Store** > **Create
parameter** once for each row of your variant. Use **Standard** tier, type
**String** and data type **text**.

| Variant | Name | Value |
|---|---|---|
| App roles and groups | `/bucket-explorer/name-to-arn/BucketExplorerReadOnly` | `arn:aws:iam::111122223333:role/service-role/BucketExplorerReadOnly` |
| App roles and groups | `/bucket-explorer/name-to-arn/BucketExplorerReadWrite` | `arn:aws:iam::111122223333:role/BucketExplorerReadWrite` |
| Groups only | `/bucket-explorer/guid-to-name/11111111-2222-3333-4444-555555555555` | `BucketExplorerReadOnly` |
| Groups only | `/bucket-explorer/guid-to-name/22222222-2222-2222-2222-222222222222` | `BucketExplorerReadWrite` |

With app roles, the name after `name-to-arn/` is the app role's Value,
written exactly as in Entra. With groups, use the object IDs of your own
Entra groups in the `guid-to-name` names. Several group IDs may point to the
same friendly name. A friendly name may hold letters, digits and `_ . -`.
Each `name-to-arn` value is the ARN of a role from Part 4. The screenshot
shows a `guid-to-name` parameter, which only the groups variant has. A
`name-to-arn` parameter has the same form.

![Parameter Store Overview of /bucket-explorer/guid-to-name/11111111-2222-3333-4444-555555555555 with tier Standard, type String, data type text and the value BucketExplorerReadOnly](images/15c-ssm-parameter.png)

Then create the signing key. Open AWS CloudShell from the console's top bar,
in `us-east-1`, and run:

```bash
aws ssm put-parameter --name /bucket-explorer/signing-key --type SecureString \
  --value "$(python3 -c 'import secrets; print(secrets.token_urlsafe(48))')"
```

This creates a Standard `SecureString` parameter with 64 random characters,
encrypted with the AWS managed key `aws/ssm`. The value is never shown, and
the shell history keeps only the command. The AWS CLI's own command history
would keep the value too, but it is off unless `cli_history` is turned on in
the CLI's configuration. Do not open the value in the Parameter Store console
or take a screenshot of it. The function treats a key shorter than 32
characters as missing.

To rotate the key, run the same command with `--overwrite` added. For up to 5
minutes (`ROLE_MAP_TTL`, step E.5) some function instances still use the old
key and others the new one, so a sign-in in that window can fail the
signature check. After those 5 minutes every stored value stops working, and
each Entra user gets their Entra roles back at their first sign-in at Entra.

Whoever can create or change these parameters decides who gets which role.
So does whoever can change the app roles, the app's assignments or, with
groups, the groups' members in Entra:
[Entra ID setup](entra-id.md#who-decides-roles) lists who that is, and you
check them as you check the grants below. Whoever can read the key, or
invoke the function, can sign a value for any user and any app role or
group. With the AWS managed key `aws/ssm`, anyone in the account
who may call `ssm:GetParameter`, `ssm:GetParameters` or
`ssm:GetParameterHistory` on `/bucket-explorer/signing-key`, or
`ssm:GetParametersByPath` on `/bucket-explorer` or `/`, can read the key:
[AWS says](https://docs.aws.amazon.com/systems-manager/latest/userguide/sysman-paramstore-access.html)
that all users in the account have access to the AWS managed key, and that
`GetParametersByPath` returns every parameter under the path it is allowed
on. AWS's
[`ReadOnlyAccess`](https://docs.aws.amazon.com/aws-managed-policy/latest/reference/ReadOnlyAccess.html)
policy holds all of these grants, because it allows `ssm:Get*` on `*`. Before
you start, check who holds any of these grants, on the key, on those two
paths or on a pattern that matches them, such as `parameter/*`,
`parameter/bucket-explorer*` or `*`, including through the action `ssm:*`.
Check also who holds `lambda:InvokeFunction` on the function. Leave
`ssm:PutParameter` and `ssm:Get*` on `/bucket-explorer/*`, `/bucket-explorer`
and `/` to the people who manage access. The identity pool still hands out
only roles that trust it.

If `ssm:Get*` should not be enough to read the key, you can store it under a
customer managed KMS key instead, at $1 a month per key
([KMS pricing](https://aws.amazon.com/kms/pricing/)). KMS requests are
charged at the same rate under either key, so the $1 is the difference,
unless you rotate the KMS key: its first and second rotation each add $1 a
month. The `put-parameter` command above then takes `--key-id` with the KMS
key, and `--overwrite` if the signing key is already stored under `aws/ssm`.
That writes a new random value, so it also rotates the signing key (see
above). Whoever runs it needs `kms:Encrypt` on the KMS key, and the
function's role needs `kms:Decrypt` on it (step E.6). With the
[default key policy](https://docs.aws.amazon.com/kms/latest/developerguide/key-policy-default.html),
IAM policies in the account can still grant `kms:Decrypt` on the KMS key, and
`ReadOnlyAccess` does not include it. Anyone who may invoke the function can
still have it sign a value.

#### E.5 Set the environment variables

On the function's **Configuration** tab, choose **Environment variables** >
**Edit**, add these five and choose **Save**.

| Key | Value |
|---|---|
| `ROLE_SOURCE` | `ssm` |
| `ROLE_CLAIM_FORMAT` | `name` with app roles, `guid` with groups |
| `SSM_GUID_PREFIX` | `/bucket-explorer/guid-to-name` (read only with groups) |
| `SSM_NAME_PREFIX` | `/bucket-explorer/name-to-arn` |
| `ROLE_MAP_TTL` | `300` |

With `name` the function reads Entra's `roles` claim, and with `guid` the
`groups` claim and the `guid-to-name` parameters. Set the value exactly to
`name` or `guid`, in upper or lower case. Without the variable the function
reads `groups`. Any other value, an empty one included, reads `roles`.

The function keeps each value for `ROLE_MAP_TTL` seconds, so a changed
parameter takes up to 5 minutes to apply. It signs at most 9 values per
user: the first 9 that pass its check, in the order Entra sends them, so
that the key and the values fit one Parameter Store read. A value passes
with letters, digits and `_ . -`, up to 128 characters. Entra allows other
characters in an app role Value, and the function skips such a Value without
a log line.

#### E.6 Give the function its permissions

1. On **Configuration** > **Permissions**, choose the execution role
   `bucket-explorer-role-mapper-role-EXAMPLE`. It opens in IAM.
2. Choose **Add permissions** > **Create inline policy**, choose **JSON** and
   paste the policy below.
3. Choose **Next**, enter `bucket-explorer-role-mapper-entra` as the **Policy
   name** and choose **Create policy**.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ReadRoleMap",
      "Effect": "Allow",
      "Action": "ssm:GetParameters",
      "Resource": [
        "arn:aws:ssm:us-east-1:111122223333:parameter/bucket-explorer/guid-to-name/*",
        "arn:aws:ssm:us-east-1:111122223333:parameter/bucket-explorer/name-to-arn/*",
        "arn:aws:ssm:us-east-1:111122223333:parameter/bucket-explorer/signing-key"
      ]
    }
  ]
}
```

With app roles you can leave out the `guid-to-name/*` line: the function
reads those parameters only with groups.

The policy needs no `kms:Decrypt` statement:
[AWS says](https://docs.aws.amazon.com/systems-manager/latest/userguide/sysman-paramstore-access.html)
that all users in the account have access to the AWS managed key `aws/ssm`.
With a customer managed key (step E.4), add `kms:Decrypt` on that key.
Anyone who can change the function's code or configuration can read the
key through it, and so can anyone allowed `iam:PassRole` on
`bucket-explorer-role-mapper-role-EXAMPLE` together with
`lambda:CreateFunction`, through a new function that runs with that role.

Anyone who may invoke the function can have it sign a value for any user and
any app role or group: the function cannot tell a test event from Cognito's.
`lambda:InvokeFunction` on `bucket-explorer-role-mapper` is such a grant, and
so is the console's **Test** tab (step 6.4). Check who holds it, and allow
only the people who manage access.

#### E.7 Add the inbound federation trigger

1. In the Cognito console, open `YOUR-POOL-NAME` > **Extensions** and choose
   **Add Lambda trigger**.
2. Choose **Federation**, then **Inbound federation trigger**, and assign
   `bucket-explorer-role-mapper`.
3. Choose **Save changes**.

At each sign-in at Entra, Cognito calls this trigger before it creates or
updates the user, for new and returning users, as the
[inbound federation trigger](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-lambda-inbound-federation.html)
page describes. The function takes the app role
Values from Entra's `roles` claim, or with groups the group IDs from the
`groups` claim, and signs them with an expiry one hour ahead. It returns
Entra's other claims as text, with numbers and lists written as JSON and
null claims left out, and drops `roles` and `groups`, so the `email`
mapping still works. A user for whom Entra sends nothing the function can
sign gets a signed empty list, which replaces any older value.

If the function cannot read the key, it changes nothing and the user still
signs in. A value from an earlier sign-in at Entra then stays until it
expires, at most one hour after that sign-in. The function stops waiting for
Parameter Store after 3 seconds in either trigger, which leaves room inside
Cognito's 5 seconds for the function to start (capture check S8). AWS lists
Lambda triggers in every Cognito feature plan.

[Managed login](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-managed-login.html)
also sets a session cookie at each sign-in. For one hour after
a sign-in at Entra, the user can sign in again with that cookie: Cognito
asks neither Entra nor this trigger, and the function uses the stored value.
Removing a user's app role assignment, or with groups their group
membership, therefore takes effect at their next sign-in at Entra, at most
one hour after their last one, when the stored value also expires. The
token and credentials from a cookie sign-in keep the old role for up to one
more hour.

#### E.8 Keep Entra users separate

Do not link Entra users to local users of the pool. A linked user has an
`EntraID` identity and a password, and could sign in with the password
without Entra. The function therefore gives a linked user no Entra role and
logs `No Entra roles: NotProviderProfile`.

#### Check it

Sign in through the app with the Entra test user from
[Entra ID setup](entra-id.md#before-you-start), who is not an administrator.
With app roles, the picker lists the Values of the user's app roles, such as
`BucketExplorerReadOnly`. With groups, it lists the friendly names of the
user's assigned groups. If it does not, open
the function's **Monitor** tab > **View CloudWatch logs**. A line that starts
with `Entra roles not signed:` or `No Entra roles:` names the reason (see
[Troubleshooting](#troubleshooting)).

## Part 7: Bucket CORS

Use the CORS rule of single-role
[Part 5](../oidc-single-role/README.md#part-5-bucket-cors) on
`YOUR-BUCKET`. If you did that part, the rule is already in place.

![S3 Cross-origin resource sharing (CORS) section of YOUR-BUCKET with the saved rule for https://d111111abcdef8.cloudfront.net](../oidc-single-role/images/22-s3-cors.png)

## Part 8: config.json

Create `config.json` on your computer:

```json
{
  "idp": {
    "authorizeUrl": "https://YOUR-POOL-DOMAIN.auth.us-east-1.amazoncognito.com/oauth2/authorize",
    "tokenUrl":     "https://YOUR-POOL-DOMAIN.auth.us-east-1.amazoncognito.com/oauth2/token",
    "clientId":     "YOUR-CLIENT-ID",
    "scope":        "openid"
  },
  "aws": {
    "region":             "us-east-1",
    "identityPoolId":     "us-east-1:00000000-0000-0000-0000-000000000000",
    "identityPoolRegion": "us-east-1",
    "loginProviderKey":   "cognito-idp.us-east-1.amazonaws.com/us-east-1_XXXXXXXXX"
  },
  "role-selection": true,
  "persist-session": false
}
```

| Key | Value |
|---|---|
| `idp.authorizeUrl`, `idp.tokenUrl` | Your domain from single-role step 2.4 plus `/oauth2/authorize` and `/oauth2/token` |
| `idp.clientId` | The client ID from single-role step 2.2 |
| `aws.region` | The region of `YOUR-BUCKET` |
| `aws.identityPoolId` | The identity pool ID from step 3.5 |
| `aws.identityPoolRegion` | The identity pool's region. Without it the app uses `us-east-1` |
| `aws.loginProviderKey` | The `issuer` from single-role step 2.5 without `https://` |
| `role-selection` | `true` for the role picker |

`aws.roleArn` and `aws.durationSeconds` are not used in this mode. The
credentials from the identity pool last one hour. With Entra ID users only,
you can add `"identityProvider": "EntraID"` to the `idp` block. The sign-in
popup then goes straight to Entra and local users can no longer sign in.

The file can also set `allow-access-keys`. Leave it out or set it to
`false`. Long-term IAM user access keys are not AWS best practice:
[AWS recommends](https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices.html)
federation and temporary credentials, which this guide sets up.

Upload the file to the root of `YOUR-APP-BUCKET`, next to `index.html`. If it
replaces the single-role `config.json`, create an invalidation for
`/config.json` afterwards, as in single-role
[Part 6](../oidc-single-role/README.md#part-6-configjson). Otherwise
CloudFront can serve the old copy for up to 24 hours.

## Part 9: First sign-in and role switch

1. Open `https://d111111abcdef8.cloudfront.net/`, or reload it.
2. In Settings, under **Authentication**, set **Method** to **Sign in with
   your identity provider (OIDC)** and choose **Sign in**.
3. Sign in as `user@example.com` in the popup, as in items 3 and 4 of
   single-role [Part 7](../oidc-single-role/README.md#part-7-first-sign-in).
4. The popup closes. Settings shows **Signed in · expires** and a **Role**
   dropdown set to `BucketExplorerReadOnly`.

   ![Bucket Explorer Settings with Signed in · expires and the Role dropdown set to BucketExplorerReadOnly](images/16-app-signed-in-role.png)

5. Open the **Role** dropdown. It lists `BucketExplorerReadOnly` and
   `BucketExplorerReadWrite`. Leave it on `BucketExplorerReadOnly`.

   ![Role dropdown open with BucketExplorerReadOnly and BucketExplorerReadWrite](images/17-app-role-picker.png)

6. Under **Bucket**, enter `YOUR-BUCKET` and choose **Open bucket**.
7. Upload a small file. The upload fails, because the read-only role cannot
   write. The **Progress** column shows **Access Denied** in a red bar.
   The upload button reads **Uploaded** once every file is done, whatever
   the outcome.

   ![Upload dialog for YOUR-BUCKET with Access Denied in a red bar in the Progress column under BucketExplorerReadOnly](images/18-app-upload-refused.png)

8. Open Settings again and set **Role** to `BucketExplorerReadWrite`. The
   open bucket view reloads with the new role.
9. Upload the file again. This time it is stored.

   ![Upload dialog for YOUR-BUCKET with the file uploaded to 100% after the switch to BucketExplorerReadWrite](images/19-app-upload-done.png)

The switch reuses the token in memory. A page reload signs you out of the
app, because the token is kept only in memory: Settings shows no **Role**
dropdown until you sign in again. **Sign out** in the app clears the AWS
credentials, the token and the role list, and leaves your Cognito session in
place. For up to one hour after you entered your password, **Sign in** may
then complete without asking for it.

## Test locally (optional)

Follow single-role
[Test locally](../oidc-single-role/README.md#test-locally-optional) with the
`config.json` from Part 8. Nothing else changes.

## Troubleshooting

For hosting, the sign-in popup, `redirect_mismatch`, scopes and CORS, see the
single-role [Troubleshooting](../oidc-single-role/README.md#troubleshooting)
table.

| What you see | Cause | Fix |
|---|---|---|
| `OIDC config error: "role-selection" is enabled but "aws.identityPoolId" and/or "aws.loginProviderKey" are missing from config.json.` | A key is missing or misspelled | Compare the file with Part 8 |
| `Signed in, but no assumable roles were found in the token.` | The user is in no group with a role, or the trigger is missing or not yet active. For an Entra user, the function found no role for what Entra sent | Check the groups (Part 5) and the trigger (step 6.5). Wait 70 seconds after adding the trigger. For an Entra user, see the Entra rows below |
| An error text above the Cognito sign-in prompt | The function failed, for example because the code was pasted into the wrong file | Open the function's **Monitor** tab > **View CloudWatch logs**; compare with step 6.2 |
| The picker shows one role | The user is in one group, or an Entra user has one app role or one assigned group | Add the user to the other group (step 5.3) and sign in again. For an Entra user, assign the other app role or group ([Entra ID setup](entra-id.md#step-7-require-assignment)) |
| An identity pool error that names the token or the provider | `aws.loginProviderKey` is not the pool's issuer without `https://`, or the identity pool's provider names another app client | Check Part 8 and step 3.3 |
| An identity pool error about the role | The role's trust policy names another identity pool ID or lacks `aud` | Check steps 4.4 and 4.7 |
| An identity pool error that it cannot find the pool, while the ID is right | `aws.identityPoolRegion` is missing, so the app asks `us-east-1` | Set it (Part 8) |
| **Access Denied** on upload or delete | `BucketExplorerReadOnly` is selected | Switch the role (Part 9, item 8) |
| After a page reload, Settings shows no **Role** dropdown | The app keeps the token only in memory, so a reload signs you out | Sign in again (Part 9) |
| The old single-role sign-in still runs | CloudFront serves the old `config.json` | Invalidate `/config.json` (Part 8) |
| Entra users get no role, and the log shows `Entra roles not signed:` or `No Entra roles:` with `AccessDeniedException` | The execution role lacks the inline policy | Step E.6 |
| The same lines with `ReadTimeoutError`, `ConnectTimeoutError`, `EndpointConnectionError`, `ConnectionClosedError` or `Deadline` | Parameter Store did not answer in time, or the connection failed | Sign in again at Entra |
| The same lines with `NoDeadline` | The runtime ran the function off its main thread, so the function could not set its 3-second limit and did not read Parameter Store. Entra users get no Entra role while this happens; roles from Cognito groups are kept | Check that the function runs on the runtime step 6.1 picks (**Python 3.15**), and keep the log line |
| The same lines with `ValueError` | `ROLE_MAP_TTL` is not a whole number | Step E.5 |
| The same lines with `NoSigningKey` | `/bucket-explorer/signing-key` is missing or shorter than 32 characters | Step E.4, then wait 5 minutes |
| `No Entra roles: NoSignedValue` | The inbound federation trigger is missing or failed (look for an `Entra roles not signed:` line), or Cognito did not store the value | Steps E.7 and E.2 |
| `No Entra roles: BadSignature` | The value was changed, belongs to another user, or was signed with a key that has since been rotated. After a `User name is neither sub nor the provider name and sub` line, see the next row | Sign in again at Entra |
| `User name is neither sub nor the provider name and sub: signed as it is` | At a sign-in at Entra, the user name Cognito passed was neither Entra's `sub` claim nor `EntraID_` and `sub`, or Entra sent no `sub`. The function signed the user name as it came, so the check at token time gives `BadSignature` unless that name is the `userId` in the user's `identities` | Keep the line and its time: the function knows only those two forms of the user name, so this form needs a change in the function |
| `No Entra roles: NotProviderProfile` | The user's `identities` name `EntraID`, but the user name is not `EntraID_` and the `userId` of that entry: a local user linked to an Entra identity | Keep Entra users separate (step E.8). Give a linked user a Cognito group instead (Part 5) |
| `No Entra roles: SeveralProviderEntries` | More than one `EntraID` entry in the user's `identities` fits the user name, so the function cannot tell which one the value was signed for | Check the user's `identities`: the user gets no Entra role until one such entry is left |
| `No Entra roles: ExpiredValue` | The last sign-in at Entra was more than an hour ago, and a cookie sign-in reused its value | Sign in again at Entra |
| `No Entra roles: MalformedValue` | `custom:idp_roles` holds a value the function did not write | Sign in again at Entra |
| `No Entra roles: EmptyValue` | Entra sent nothing the function can sign in the claim that `ROLE_CLAIM_FORMAT` selects: the user has no app role or assigned group (an administrator without an assignment, for example), every Value has a character other than letters, digits and `_ . -`, `ROLE_CLAIM_FORMAT` does not match the variant, or with groups **Emit groups as role claims** is on | Check the user's assignment in [Entra ID setup](entra-id.md#step-7-require-assignment) and the `ROLE_CLAIM_FORMAT` variable (step E.5) |
| `Entra roles not signed:` or `No Entra roles:` followed by another name or a number | Parameter Store refused or failed the read | Check the log line and sign in again |
| An Entra user with more than 9 app roles or assigned groups lacks some of their roles, with no log line | The function signs only the first 9 values that pass its check, in the order Entra sends them (step E.5) | Give the user at most 9 app roles or assigned groups that grant roles |
| Entra users get no role, and the log shows none of these lines | The provider is not named `EntraID`, a signed Value or group ID has no matching parameter, a parameter value is not an ARN, or with app roles **Emit groups as role claims** is on, so Entra sends group IDs in `roles` | Check the provider name (step E.2), the parameters (step E.4) and the groups claim in [Entra ID setup](entra-id.md#step-4-create-the-app-roles) |
| An Entra error page or code that starts with `AADSTS` | A setting in Entra | [Entra ID setup](entra-id.md#troubleshooting) |

## Clean up

1. In the Cognito console, open `YOUR-POOL-NAME` > **Extensions** and delete
   the pre token generation trigger, and the inbound federation trigger if
   you added it.
2. Delete the identity pool `bucket-explorer`.
3. In the Lambda console, delete `bucket-explorer-role-mapper`. In IAM,
   delete its execution role `bucket-explorer-role-mapper-role-EXAMPLE`. In
   CloudWatch, delete the log group `/aws/lambda/bucket-explorer-role-mapper`.
4. In IAM, delete the roles `BucketExplorerReadOnly` and
   `BucketExplorerReadWrite` and the policies `bucket-explorer-read-policy`
   and `bucket-explorer-write-policy`. If the identity pool wizard's policy
   from step 3.2 is a managed policy, delete it too.
5. If you did the Entra ID part: delete the parameters under
   `/bucket-explorer/` in Parameter Store, the signing key included, and the
   identity provider `EntraID` in the user pool. The custom attribute
   `custom:idp_roles` stays until you delete the user pool. In the Microsoft
   Entra admin center, delete the app registration `bucket-explorer`, and
   with groups the groups `bucket-explorer-read-only` and
   `bucket-explorer-read-write`, as in
   [Entra ID setup](entra-id.md#clean-up).
6. Then follow single-role [Clean up](../oidc-single-role/README.md#clean-up)
   for the hosting, the user pool and the CORS rule. The user pool groups go
   with the user pool.
