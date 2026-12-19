# Entra ID setup

This page is work in progress. It has no screenshots yet.

These steps set up Microsoft Entra ID for
[Optional: Entra ID users](README.md#optional-entra-id-users) of the
[OIDC multi role](README.md) guide, in the Microsoft Entra admin center. You
register an application for the Cognito user pool and choose how Entra tells
the pool a user's roles:

- With app roles, the application defines one app role per IAM role, and you
  assign each user the app roles they may use. Entra sends the Values of the
  user's app roles in the `roles` claim. The guide uses app roles.
- With groups, you create one security group per IAM role and assign the
  groups to the application. Entra sends the object IDs of the user's
  assigned groups in the `groups` claim.

One deployment uses one of them. Steps 1 to 3, 6 and 7 are for both, step 4
is for app roles only and step 5 for groups only.

## Before you start

You need:

- A Microsoft Entra tenant, and an account in it with at least the Cloud
  Application Administrator role. With groups, the account also needs the
  Groups Administrator or User Administrator role to create the groups.
- With groups, Microsoft Entra ID P1 or P2.
  [Microsoft says](https://learn.microsoft.com/entra/identity/enterprise-apps/assign-user-or-group-access-portal)
  that group-based assignment requires P1 or P2. It lists the assignment of
  individual users, which the app roles steps use, without a licence.
- A test user who is not a Global Administrator and has an email address in
  Entra. Global Administrators can sign in to the application whether or not
  they are assigned, so they do not show whether the assignment works. Entra
  sends the `email` claim only if an email address is associated with the
  user account.
- The user pool domain `YOUR-POOL-DOMAIN` from single-role step 2.4.

If your tenant uses security defaults, every user has to register for
multifactor authentication, and Cognito cancels a sign-in that does not
complete within 5 minutes. Sign the test user in once directly at
Microsoft, for example in the My Apps portal, before the first sign-in
through the app, so that such first steps are done.

## Step 1: Register the application

1. In the Microsoft Entra admin center, browse to **Entra ID** > **App
   registrations** and select **New registration**.
2. For **Name**, enter `bucket-explorer`.
3. Under **Supported account types**, select **Single tenant only**.
4. Select **Register**.
5. On the application's **Overview** page, copy the **Application (client)
   ID**. It is `YOUR-ENTRA-CLIENT-ID` in step E.2.
6. Browse to **Entra ID** > **Overview** > **Properties** and copy the
   **Tenant ID**. It is `YOUR-TENANT-ID` in step E.2.

The Cognito app client and the identity pool of the guide have the same name,
`bucket-explorer`. This one is the Entra app registration. Registering it
also creates its service principal, which the admin center lists under
**Enterprise apps** (step 7).

## Step 2: Add the redirect URI

1. In **App registrations**, select `bucket-explorer`. Under **Manage**,
   select **Authentication**.
2. On the **Redirect URI configuration** tab, select **Add Redirect URI**.
3. Select **Web** and enter
   `https://YOUR-POOL-DOMAIN.auth.us-east-1.amazoncognito.com/oauth2/idpresponse`.
4. Select **Configure**.

Entra sends the sign-in result to this address, where Cognito collects it.
**Web** is the platform for an app that runs on a server, and Cognito
exchanges the code for tokens from its own side. Redirect URIs are
case-sensitive and must begin with `https`.

## Step 3: Create the client secret

1. In `bucket-explorer`, select **Certificates & secrets** > **Client
   secrets** > **New client secret**.
2. Add a description, select when the secret expires and select **Add**.
3. Copy the secret's **Value** now. Entra never shows it again after you
   leave the page.

Step E.2 needs the **Value**. A client secret lasts at most 24 months, and
Microsoft recommends less than 12. Note the expiry date: once the secret has
expired, Entra refuses Cognito's token request, and no Entra user can sign
in until you create a new secret and enter it in step E.2.

Microsoft says client secrets are less secure than certificates or federated
credentials and should not be used in production environments. A Cognito
OIDC provider needs a client secret, sent with `client_secret_post`.

## Step 4: Create the app roles

With app roles only. Skip this step if you use groups.

1. In `bucket-explorer`, under **Manage**, select **App roles** > **Create
   app role**.
2. For **Display name**, enter `Bucket Explorer read-only`.
3. For **Allowed member types**, choose **Users/Groups**.
4. For **Value**, enter `BucketExplorerReadOnly`.
5. For **Description**, enter a short description.
6. Keep **Do you want to enable this app role?** selected and select
   **Apply**.
7. Create a second app role the same way, with the display name
   `Bucket Explorer read-write` and the Value `BucketExplorerReadWrite`.

Entra puts the Value, not the display name, into the `roles` claim. The
Value is also the name of the parameter in step E.4 and the label in the
app's picker. Use only letters, digits and `_ . -` in a Value. Entra allows
other characters too, and the function skips a Value that has one, without a
log line.

The application needs no groups claim with app roles. If it has one under
**Token configuration**, leave **Emit groups as role claims** cleared. With
that option, Entra sends group IDs in the `roles` claim and none of the app
roles.

## Step 5: Add the groups claim and the groups

With groups only. Skip this step if you use app roles.

1. In `bucket-explorer`, under **Manage**, select **Token configuration** >
   **Add groups claim**.
2. Select **Groups assigned to the application** and no other group type.
   Leave **Emit groups as role claims** cleared and the other settings as
   they are, and select **Save**.
3. Browse to **Entra ID** > **Groups** > **All groups** and select **New
   group**.
4. For **Group type**, choose **Security**. For **Group name**, enter
   `bucket-explorer-read-only`. For **Membership type**, choose
   **Assigned**.
5. Under **Members**, add the test user. Select **Create**.
6. Create the group `bucket-explorer-read-write` the same way.
7. Open each group, select **Properties** and copy the **Object ID**.

The two object IDs are the `guid-to-name` parameter names of step E.4, shown
there as `11111111-2222-3333-4444-555555555555` and
`22222222-2222-2222-2222-222222222222`. By default the claim holds group
object IDs.

With **Groups assigned to the application**, Entra sends only the groups
assigned to the application in step 7, and only to their direct members:
nested groups do not count.

Add owners to a group only if they may decide who gets its role: a group's
owners can manage its members. Create the groups here, in the admin center.
Microsoft says that security groups created by self-service in the My Groups
portal are available to join for all users.

## Step 6: Grant admin consent

1. In `bucket-explorer`, select **API permissions** > **Add a permission** >
   **Microsoft Graph** > **Delegated permissions**.
2. Select `openid` and `email`, and `profile` if you add it to **Authorized
   scopes** in step E.2. Select **Add permissions**.
3. Select **Grant admin consent for** your tenant, then select **Yes**.
4. Select **Refresh** and check that **Status** shows **Granted for** your
   tenant for each permission.

The application requires assignment (step 7), and Microsoft allows no user
consent for such an application, so an administrator consents for all
users. The consent covers only the permissions configured here, so they
must include every scope that step E.2 asks for. If you add a scope in E.2
later, add it here and grant consent again.

`User.Read` is already in the list, because Entra adds it to each new
registration. Leave it. The consent grants it too.

## Step 7: Require assignment

1. Browse to **Entra ID** > **Enterprise apps** > **All applications** and
   select `bucket-explorer`.
2. Under **Manage**, select **Properties**. Set **Assignment required?** to
   **Yes**, leave **Enabled for users to sign in?** on **Yes** and select
   **Save**.
3. Select **Users and groups** > **Add user/group**. Under **Users and
   groups**, select **None Selected**.
4. With app roles, select the test user. With groups, select the groups
   `bucket-explorer-read-only` and `bucket-explorer-read-write`. Then choose
   **Select**.
5. Under **Select a role**, with app roles choose `Bucket Explorer
   read-only`. With groups, keep the default role **Default Access**.
6. Select **Assign**.
7. With app roles, assign the test user `Bucket Explorer read-write` the same
   way, so that the picker lists both roles.

With **Assignment required?** on **Yes**, Entra stops a user who is not
assigned, with the error `AADSTS50105`. Global Administrators pass this
setting. A user who does sign in, but for whom
Entra sends nothing the function can sign, gets no role, and the function
logs `No Entra roles: EmptyValue`. With **Enabled for users to sign in?** on
**No**, Entra issues no tokens for the application and nobody can sign in.

Assigning a group needs Entra ID P1 or P2, and only its direct members get
access: the assignment does not cascade to nested groups.

## What goes into steps E.2, E.4 and E.5

Continue with step
[E.1](README.md#e1-add-the-custom-attribute) of the guide. These values go
into its steps:

| Value | From | Goes into |
|---|---|---|
| Application (client) ID, `YOUR-ENTRA-CLIENT-ID` | Step 1 | Step E.2, the client ID |
| Tenant ID, `YOUR-TENANT-ID` | Step 1 | Step E.2, **Issuer URL** `https://login.microsoftonline.com/YOUR-TENANT-ID/v2.0` |
| The client secret's **Value** | Step 3 | Step E.2, the client secret |
| The scopes with admin consent | Step 6 | Step E.2, **Authorized scopes** |
| With app roles: the Values `BucketExplorerReadOnly` and `BucketExplorerReadWrite` | Step 4 | Step E.4, the `name-to-arn` names. Step E.5, `ROLE_CLAIM_FORMAT` `name` |
| With groups: the two object IDs | Step 5 | Step E.4, the `guid-to-name` names. Step E.5, `ROLE_CLAIM_FORMAT` `guid` |

## Who decides roles

In Entra, these people decide who gets which role:

- whoever can edit the app registration's app roles or, with groups, its
  groups claim. Microsoft's steps for app roles sign in as at least a Cloud
  Application Administrator;
- whoever can assign users or groups to the application: Cloud Application
  Administrators, Application Administrators, User Administrators, and the
  owner of the enterprise application;
- whoever can set **Assignment required?**: the owner of the enterprise
  application or at least a Cloud Application Administrator;
- with groups, whoever can change the members of the two groups: Groups
  Administrators, User Administrators and the groups' owners.

Check who holds these roles, and who is listed under **Owners** of the app
registration, of the enterprise application and of each group, as you check
who can read the signing key (step E.4 of the guide).

## Troubleshooting

The texts come from Microsoft's list of error codes. No page says whether a
user who started the sign-in at Cognito sees these on Entra's page or on
Cognito's. The two secret errors belong to the token request that Cognito
sends after the sign-in at Entra, so the user may not see their code at all.

| Code | Entra's text | Cause | Fix |
|---|---|---|---|
| `AADSTS50011` | The reply address is missing, misconfigured, or doesn't match reply addresses configured for the app | The redirect URI differs from the pool's `/oauth2/idpresponse` address | Step 2 |
| `AADSTS50105` | The signed in user isn't assigned to a role for the signed in app | The user has no assignment: no app role, or not a direct member of an assigned group | Step 7 |
| `AADSTS90094` | Administrator consent is required | A scope that step E.2 asks for has no admin consent | Step 6 |
| `AADSTS65001` | The user or administrator hasn't consented to use the application with ID X | The same | Step 6 |
| `AADSTS7000215` | Invalid client secret is provided | The secret in step E.2 is wrong, for example the Secret ID instead of the **Value** | Step 3, then E.2 |
| `AADSTS7000222` | The provided client secret keys are expired | The secret has expired | Create a new one (step 3) and enter it in E.2 |
| `AADSTS700016` | The application wasn't found in the directory/tenant | The client ID in step E.2 is wrong, or the issuer names another tenant | Step 1, then E.2 |
| `AADSTS90002` | The tenant name wasn't found in the data store | The tenant ID in the issuer of step E.2 names no tenant | Step 1, then E.2 |
| `AADSTS50194` | Application isn't configured as a multitenant application. Usage of the /common endpoint isn't supported | The issuer in step E.2 uses `common` | Use the tenant ID (step E.2) |
| `AADSTS50076` | The user must use multifactor authentication to access the resource | The tenant requires MFA, for example through security defaults or a Conditional Access policy | Complete the MFA prompt within 5 minutes. A new user registers for MFA first, by signing in once directly at Microsoft ([Before you start](#before-you-start)) |
| `AADSTS50079` | The user is required to use multifactor authentication | The same | Sign the user in once directly at Microsoft ([Before you start](#before-you-start)) |
| `AADSTS53003` | Access has been blocked by Conditional Access policies | A Conditional Access policy | Ask the tenant's administrators |
| Cognito's managed login shows `Something went wrong` | | The sign-in at Entra took more than 5 minutes | [Before you start](#before-you-start) |

## Clean up

1. In **App registrations**, delete `bucket-explorer`. Microsoft says that
   deleting an application object also deletes its service principal in your
   tenant, the entry under **Enterprise apps**.
2. With groups, browse to **Entra ID** > **Groups** > **All groups**, select
   `bucket-explorer-read-only`, select **Delete**, and do the same for
   `bucket-explorer-read-write`.
3. Delete the test user if you created it for this guide.
