# Organization SSO (OIDC)

Per-organization single sign-on against the organization's own OIDC identity provider, built on better-auth's `@better-auth/sso` plugin (`packages/auth/src/index.ts`). Enabling SSO is a data operation — provider configuration lives in `SsoProvider` database rows, no redeploy. Configuration lives in **Organization settings → SSO**, needs the `organization:configure-sso` permission (held by the Owner and Admin system roles), works with a session or an API key, except that changing a role mapping (`PUT` and `DELETE` under `role-mappings`) needs a session, and every change is audit-logged. Creating the provider, sending a client secret (even the stored one), changing the issuer, domain, domain match mode, client ID, roles claim name, or default role, verifying the domain, turning sign-in on for a provider that is off, and deleting the provider also need `organization:manage-identity-provider`, which only the Owner system role holds, because the provider decides who signs in to each account of its domain. `organization:configure-sso` alone covers the reads, a `PUT` with no `clientSecret` that only turns sign-in off or changes `required`, the connection test, and the role mapping routes. A refused call gets `403`. The raw better-auth SSO registration endpoints are blocked (`apps/api/src/auth/auth.controller.ts`); the `/organizations/sso-provider` REST API behind the settings card is the only configuration door.

For a member without `organization:manage-identity-provider`, the settings card (`apps/web/src/components/sso-settings-card.tsx`) disables the issuer, domain, domain match mode, client ID, client secret, roles claim, and default role controls and renders no delete button. Its save sends the stored values of those fields and no `clientSecret`. With that body the API lets the caller turn sign-in off and change **Require SSO**, and it refuses to turn sign-in on (`403`). The domain verification is refused too (`403`). With no provider, it shows a note that an Owner sets SSO up, and no form.

## Provider setup

The SSO card takes these values:

- **Issuer URL**: the IdP's OIDC issuer. Endpoints are resolved via OIDC discovery when you save. Each discovery failure is rejected with one message, `The issuer could not be verified.` (see [Outbound request guard](#outbound-request-guard)).
- **Email domain** — members whose email matches this domain (exactly or as a subdomain) sign in through this provider once the domain is verified. Tick **Match this domain only** (`exactDomain`) to limit the match to the domain itself, with no subdomain match.
- **Client ID / Client secret** — from the app registration at your IdP. The secret is stored server-side and never returned; leave it blank on later edits to keep the stored value.
- **Default role** (`defaultRoleId`) — the role of a member who joins through SSO with no invitation and no mapped role. Empty means the system Member role. See [JIT provisioning](#jit-provisioning).

Register the callback (redirect) URL shown on the SSO card at your IdP: `<hub origin>/api/v1/auth/sso/callback`. This URL is the same for every organization — better-auth resolves the provider from the OAuth `state` parameter rather than the URL, so one app registration at your IdP works regardless of how many organizations configure SSO. Copy the exact value with the card's copy button. Any OIDC-compliant IdP works — Okta, Microsoft Entra, Google, authentik, Dex, and others. The required scopes are always `openid`, `email`, `profile` (`DEFAULT_OIDC_SCOPES`, `packages/sso/src/sso-oidc-compat.ts`) — never `offline_access`, which Google and Cognito both reject at the authorization redirect with `invalid_scope`.

### Provider notes

The callback URL and scopes above are identical across every IdP below; these are the per-provider facts worth knowing when debugging a configuration. The customer-facing walkthrough (`apps/docs/content/organizations/single-sign-on.mdx`) has the full click-by-click steps.

- **Google Workspace** — a Web application OAuth client in Google Cloud Console (APIs & Services → Credentials). Issuer: `https://accounts.google.com`. No known gotchas.
- **AWS Cognito** — needs a Hosted UI domain configured on the User Pool (Branding → Domain) before any OAuth endpoint works at all. The grant type and scope checkboxes live on the created app client's own **Login pages** (Hosted UI) tab, not in the pool/app-client creation wizard. Enable the Authorization code grant and check OpenID + Email + Profile — an unchecked Profile silently drops `name` (and other profile claims) from the ID token.
- **Microsoft Entra ID** — the issuer entered on the card must be tenant-specific (`https://login.microsoftonline.com/<tenant-id>/v2.0`); a multi-tenant `common`/`organizations` issuer is rejected (`isUnsubstitutedEntraMultiTenantIssuer`, `packages/sso/src/sso-oidc-compat.ts`). The app registration must add `email` under Token configuration → Optional claims (ID token) — Entra omits it by default, and the callback then redirects with `missing_user_info` (`packages/auth/src/index.ts`'s `after` hook logs a warning naming the provider).
- **Keycloak**: self-hosted realms behind a reverse proxy must set `KC_HOSTNAME` to the externally reachable URL that matches the issuer entered on the card exactly, or OIDC discovery's issuer won't match and the save is rejected. The hub log line of the failure holds the code `issuer_mismatch`, the response does not.
- **Auth0** — a Regular Web Application. No known gotchas.
- **Okta** — a standard OIDC web app integration (OIDC, not SAML). The org's sign-on policy (e.g. an MFA requirement) applies to SSO sign-ins the same as any other sign-in to the app.
- **Zitadel** — by default the ID token omits profile/email claims unless "ID Token User Info Assertion" is enabled on the app; sign-in itself needs no action either way, since it falls back to the userinfo endpoint automatically when those claims are missing from the ID token. Zitadel's native roles claim is a nested object, not a plain string/array, and role-claim mapping requires that same "ID Token User Info Assertion" setting regardless of the profile-claims behavior above — see Role sync below. The project setting "Check authorization on Authentication" refuses the sign-in of a user with no role on the project before the hub sees it; leave it off if members with no role key must sign in with the default role.
- **Authentik** — an OAuth2/OpenID provider bound to an application. For `rolesClaimName` mapping (read exclusively from the ID token, see Role sync below), the provider needs **Include claims in id_token** enabled; without it, a custom scope-claim mapping (e.g. a `groups` claim built from `request.user.ak_groups.all()`) only reaches the userinfo response and role mapping silently falls back to the default role. Verified live against a real Authentik instance: with the setting on, the mapped role resolves correctly (`assignedRoleId` + `roleLockedByIdp`) and `test-connection`'s `roleMapping` diagnostic reports `configured-and-verified`.

### Setup snippets

Ready-to-run CLI/API setup for each IdP: the app registration/client, the redirect URI, enough role/group configuration to get a claim onto the **ID token** specifically (not just userinfo — see Role sync below for why that distinction matters), and a test group + test user assigned to it. Each snippet is self-contained — edit only the variables block at the top, then run the rest as-is. These stand up a working test configuration, not a production-hardening guide.

#### AWS Cognito

```bash
# --- variables ---
AWS_REGION="us-east-2"
USER_POOL_ID="us-east-2_xxxxxxxxx"              # existing Cognito User Pool
POOL_DOMAIN="your-boss-pool"                    # Hosted UI domain prefix, must be globally unique
CALLBACK_URL="https://your-hub.example.com/api/v1/auth/sso/callback"
CLIENT_NAME="boss-sso"
TEST_GROUP="boss-admins"
TEST_EMAIL="sso-admin@yourcompany.com"          # this pool's UsernameAttributes must include email
TEST_PASSWORD="ChangeMe!2026Xq"

export AWS_DEFAULT_REGION="$AWS_REGION"

# Hosted UI domain must exist before any OAuth endpoint works at all (fine to skip if already set)
aws cognito-idp create-user-pool-domain --user-pool-id "$USER_POOL_ID" --domain "$POOL_DOMAIN" || true

# authorization_code grant + openid/email/profile scopes only — never offline_access, Cognito rejects it
# at the authorization redirect. An unchecked "Profile" scope silently drops `name` from the ID token.
CLIENT_JSON=$(aws cognito-idp create-user-pool-client \
  --user-pool-id "$USER_POOL_ID" \
  --client-name "$CLIENT_NAME" \
  --generate-secret \
  --allowed-o-auth-flows code \
  --allowed-o-auth-flows-user-pool-client \
  --allowed-o-auth-scopes openid email profile \
  --callback-urls "$CALLBACK_URL" \
  --supported-identity-providers COGNITO)
CLIENT_ID=$(echo "$CLIENT_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin)['UserPoolClient']['ClientId'])")
CLIENT_SECRET=$(echo "$CLIENT_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin)['UserPoolClient']['ClientSecret'])")
echo "client id: $CLIENT_ID"
echo "client secret: $CLIENT_SECRET"   # not retrievable again later

# cognito:groups is a native, ID-token-only claim (never on /oauth2/userInfo) — no Lambda needed.
aws cognito-idp create-group --user-pool-id "$USER_POOL_ID" --group-name "$TEST_GROUP" --description "boss SSO test admins"

aws cognito-idp admin-create-user --user-pool-id "$USER_POOL_ID" --username "$TEST_EMAIL" \
  --user-attributes Name=email,Value="$TEST_EMAIL" Name=email_verified,Value=true \
  --message-action SUPPRESS

aws cognito-idp admin-set-user-password --user-pool-id "$USER_POOL_ID" --username "$TEST_EMAIL" \
  --password "$TEST_PASSWORD" --permanent

aws cognito-idp admin-add-user-to-group --user-pool-id "$USER_POOL_ID" --username "$TEST_EMAIL" --group-name "$TEST_GROUP"

echo "issuer: https://cognito-idp.${AWS_REGION}.amazonaws.com/${USER_POOL_ID}"
echo "rolesClaimName: cognito:groups"
```

Verified live against a real Cognito user pool: every command above, end to end, including the group assignment confirmed via `admin-list-groups-for-user`.

#### Microsoft Entra ID

```bash
# --- variables ---
TENANT_ID="00000000-0000-0000-0000-000000000000"
APP_DISPLAY_NAME="boss-sso"
CALLBACK_URL="https://your-hub.example.com/api/v1/auth/sso/callback"
ROLE_VALUE="admin"
GROUP_NAME="boss-admins"
TEST_USER_UPN="sso-admin@yourtenant.onmicrosoft.com"
TEST_USER_PASSWORD="ChangeMe!2026Xq"

az login --tenant "$TENANT_ID"

# App Roles manifest (az ad app create/update take this directly — no az rest needed for the role itself)
cat > /tmp/boss-app-roles.json <<EOF
[{
  "allowedMemberTypes": ["User"],
  "description": "boss SSO admin role",
  "displayName": "Admin",
  "isEnabled": true,
  "value": "$ROLE_VALUE"
}]
EOF

# Entra omits 'email' from the ID token by default — the callback rejects the sign-in with
# missing_user_info unless this optional claim is added.
cat > /tmp/boss-optional-claims.json <<EOF
{"idToken": [{"name": "email", "essential": false}]}
EOF

APP_JSON=$(az ad app create --display-name "$APP_DISPLAY_NAME" \
  --sign-in-audience AzureADMyOrg \
  --web-redirect-uris "$CALLBACK_URL" \
  --app-roles @/tmp/boss-app-roles.json \
  --optional-claims @/tmp/boss-optional-claims.json)
APP_ID=$(echo "$APP_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin)['appId'])")
APP_ROLE_ID=$(echo "$APP_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin)['appRoles'][0]['id'])")

# a service principal is required for sign-in and role assignment — app registrations alone can't sign in
SP_OBJECT_ID=$(az ad sp create --id "$APP_ID" --query id -o tsv)
CLIENT_SECRET=$(az ad app credential reset --id "$APP_ID" --display-name boss-sso --years 1 --query password -o tsv)
echo "client id: $APP_ID"
echo "client secret: $CLIENT_SECRET"

# test group + test user, then assign the group to the app role — this still asserts the role through the
# regular 'roles' ID-token claim (group assignment needs Entra ID P1+; individual-user assignment doesn't)
GROUP_ID=$(az ad group create --display-name "$GROUP_NAME" --mail-nickname "$GROUP_NAME" --query id -o tsv)
USER_ID=$(az ad user create --display-name "Sso Admin" --user-principal-name "$TEST_USER_UPN" \
  --password "$TEST_USER_PASSWORD" --force-change-password-next-sign-in false --query id -o tsv)
az ad group member add --group "$GROUP_ID" --member-id "$USER_ID"

az rest --method POST --uri "https://graph.microsoft.com/v1.0/servicePrincipals/$SP_OBJECT_ID/appRoleAssignedTo" \
  --body "{\"principalId\": \"$GROUP_ID\", \"resourceId\": \"$SP_OBJECT_ID\", \"appRoleId\": \"$APP_ROLE_ID\"}"

echo "issuer: https://login.microsoftonline.com/$TENANT_ID/v2.0"
echo "rolesClaimName: roles"
```

Verified against current `az ad app`/`az ad sp`/`az ad group`/`az ad user` CLI reference and the Microsoft Graph `appRoleAssignedTo` API docs (not run live — this account's service principal isn't scoped for `Application.ReadWrite.All` in this environment).

#### Keycloak

```bash
# --- variables ---
KC_SERVER="https://keycloak.yourcompany.com"
KC_ADMIN_USER="admin"
KC_ADMIN_PASSWORD="changeme"
REALM="boss"
CLIENT_ID="boss-sso"
CALLBACK_URL="https://your-hub.example.com/api/v1/auth/sso/callback"
ROLE_NAME="boss-admin"
TEST_GROUP="boss-admins"
TEST_USERNAME="sso-admin"
TEST_PASSWORD="ChangeMe!2026Xq"

kcadm.sh config credentials --server "$KC_SERVER" --realm master --user "$KC_ADMIN_USER" --password "$KC_ADMIN_PASSWORD"

CLIENT_UUID=$(kcadm.sh create clients -r "$REALM" -s clientId="$CLIENT_ID" -s protocol=openid-connect \
  -s publicClient=false -s standardFlowEnabled=true -s "redirectUris=[\"$CALLBACK_URL\"]" -i)
CLIENT_SECRET=$(kcadm.sh get clients/"$CLIENT_UUID"/client-secret -r "$REALM" --fields value --format csv --noquotes)
echo "client secret: $CLIENT_SECRET"

kcadm.sh create roles -r "$REALM" -s name="$ROLE_NAME"

# id.token.claim is the part that's easy to miss: Keycloak's "Add Builtin" mapper defaults only cover
# access-token/userinfo, not the ID token, which is what boss reads the role claim from exclusively.
kcadm.sh create clients/"$CLIENT_UUID"/protocol-mappers/models -r "$REALM" \
  -s name=boss-roles \
  -s protocol=openid-connect \
  -s protocolMapper=oidc-usermodel-realm-role-mapper \
  -s 'config={"claim.name":"boss_roles","jsonType.label":"String","multivalued":"true","id.token.claim":"true","access.token.claim":"false","userinfo.token.claim":"false"}'

kcadm.sh create groups -r "$REALM" -s name="$TEST_GROUP"
GROUP_ID=$(kcadm.sh get groups -r "$REALM" -q search="$TEST_GROUP" --fields id --format csv --noquotes | tail -1)

kcadm.sh create users -r "$REALM" -s username="$TEST_USERNAME" -s enabled=true
USER_ID=$(kcadm.sh get users -r "$REALM" -q username="$TEST_USERNAME" --fields id --format csv --noquotes | tail -1)
kcadm.sh set-password -r "$REALM" --userid "$USER_ID" --new-password "$TEST_PASSWORD"

kcadm.sh add-roles -r "$REALM" --uusername "$TEST_USERNAME" --rolename "$ROLE_NAME"
kcadm.sh update users/"$USER_ID"/groups/"$GROUP_ID" -r "$REALM" -s realm="$REALM" -s userId="$USER_ID" -s groupId="$GROUP_ID" -n

echo "issuer: ${KC_SERVER}/realms/${REALM}"
echo "rolesClaimName: boss_roles"
```

Verified against the Keycloak Admin REST API reference (the surface `kcadm.sh` wraps) and this session's earlier live confirmation that the mapper's "Add to ID token" switch is what controls this.

#### Auth0

```bash
# --- variables ---
AUTH0_DOMAIN="your-tenant.us.auth0.com"
AUTH0_MGMT_CLIENT_ID="..."                      # an M2M application authorized for the Management API
AUTH0_MGMT_CLIENT_SECRET="..."
CALLBACK_URL="https://your-hub.example.com/api/v1/auth/sso/callback"
APP_NAME="boss-sso"
ROLE_NAME="boss-admin"
TEST_EMAIL="sso-admin@yourcompany.com"
TEST_PASSWORD="ChangeMe!2026Xq"

auth0 login --domain "$AUTH0_DOMAIN" --client-id "$AUTH0_MGMT_CLIENT_ID" --client-secret "$AUTH0_MGMT_CLIENT_SECRET"

# the CLI's `apps create` flags don't cover callback URLs — --data takes the full Management API payload
APP_JSON=$(auth0 apps create --json --data "{\"name\":\"$APP_NAME\",\"app_type\":\"regular_web\",\"callbacks\":[\"$CALLBACK_URL\"],\"token_endpoint_auth_method\":\"client_secret_post\"}")
CLIENT_ID=$(echo "$APP_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin)['client_id'])")
CLIENT_SECRET=$(echo "$APP_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin)['client_secret'])")
echo "client id: $CLIENT_ID"
echo "client secret: $CLIENT_SECRET"

ROLE_ID=$(auth0 roles create --name "$ROLE_NAME" --description "boss SSO test admins" --json | python3 -c "import json,sys;print(json.load(sys.stdin)['id'])")
USER_ID=$(auth0 users create --email "$TEST_EMAIL" --password "$TEST_PASSWORD" --connection-name "Username-Password-Authentication" --json | python3 -c "import json,sys;print(json.load(sys.stdin)['user_id'])")
auth0 users roles assign "$USER_ID" --roles "$ROLE_ID"

# the CLI has no `actions` command — api.idToken.setCustomClaim is only reachable via the Management API
TOKEN=$(curl -s -X POST "https://${AUTH0_DOMAIN}/oauth/token" -H "content-type: application/json" -d "{\"client_id\":\"$AUTH0_MGMT_CLIENT_ID\",\"client_secret\":\"$AUTH0_MGMT_CLIENT_SECRET\",\"audience\":\"https://${AUTH0_DOMAIN}/api/v2/\",\"grant_type\":\"client_credentials\"}" | python3 -c "import json,sys;print(json.load(sys.stdin)['access_token'])")

ACTION_ID=$(curl -s -X POST "https://${AUTH0_DOMAIN}/api/v2/actions/actions" \
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" -d '{
  "name": "boss-sso-role-claim",
  "supported_triggers": [{"id": "post-login", "version": "v3"}],
  "runtime": "node22",
  "deploy": true,
  "code": "exports.onExecutePostLogin = async (event, api) => {\n  const roles = (event.authorization || {}).roles || [];\n  if (roles.length > 0) {\n    api.idToken.setCustomClaim(\"boss_roles\", roles);\n  }\n};"
}' | python3 -c "import json,sys;print(json.load(sys.stdin)['id'])")

sleep 5   # give the action a few seconds to finish building before binding it

curl -s -X PATCH "https://${AUTH0_DOMAIN}/api/v2/actions/triggers/post-login/bindings" \
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d "{\"bindings\":[{\"ref\":{\"type\":\"action_id\",\"value\":\"$ACTION_ID\"},\"display_name\":\"boss-sso-role-claim\"}]}"

echo "issuer: https://${AUTH0_DOMAIN}/"
echo "rolesClaimName: boss_roles"
```

Verified live end to end against a real Auth0 tenant: role and user creation, role assignment, Action creation, build, and trigger binding (all cleaned up after).

#### Okta

```bash
# --- variables ---
OKTA_ORG_DOMAIN="yourorg.okta.com"
OKTA_API_TOKEN="00xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
AUTH_SERVER_ID="default"                        # the org's default Authorization Server
CALLBACK_URL="https://your-hub.example.com/api/v1/auth/sso/callback"
APP_LABEL="boss-sso"
TEST_GROUP="boss-admins"
TEST_EMAIL="sso-admin@yourcompany.com"
TEST_PASSWORD="ChangeMe!2026Xq"

BASE="https://${OKTA_ORG_DOMAIN}"
AUTH="Authorization: SSWS ${OKTA_API_TOKEN}"

APP_JSON=$(curl -s -X POST "$BASE/api/v1/apps" -H "$AUTH" -H "content-type: application/json" -d "{
  \"name\": \"oidc_client\",
  \"label\": \"$APP_LABEL\",
  \"signOnMode\": \"OPENID_CONNECT\",
  \"credentials\": {\"oauthClient\": {\"token_endpoint_auth_method\": \"client_secret_basic\"}},
  \"settings\": {\"oauthClient\": {
    \"redirect_uris\": [\"$CALLBACK_URL\"],
    \"response_types\": [\"code\"],
    \"grant_types\": [\"authorization_code\"],
    \"application_type\": \"web\",
    \"consent_method\": \"TRUSTED\"
  }}
}")
APP_ID=$(echo "$APP_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin)['id'])")
CLIENT_ID=$(echo "$APP_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin)['credentials']['oauthClient']['client_id'])")
CLIENT_SECRET=$(echo "$APP_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin)['credentials']['oauthClient']['client_secret'])")
echo "client id: $CLIENT_ID"
echo "client secret: $CLIENT_SECRET"

GROUP_ID=$(curl -s -X POST "$BASE/api/v1/groups" -H "$AUTH" -H "content-type: application/json" \
  -d "{\"profile\": {\"name\": \"$TEST_GROUP\", \"description\": \"boss SSO test admins\"}}" | python3 -c "import json,sys;print(json.load(sys.stdin)['id'])")
curl -s -X POST "$BASE/api/v1/apps/$APP_ID/groups/$GROUP_ID" -H "$AUTH"

# claimType IDENTITY puts this on the ID token; RESOURCE would put it on the access token instead
curl -s -X POST "$BASE/api/v1/authorizationServers/${AUTH_SERVER_ID}/claims" -H "$AUTH" -H "content-type: application/json" -d "{
  \"name\": \"groups\",
  \"status\": \"ACTIVE\",
  \"claimType\": \"IDENTITY\",
  \"valueType\": \"GROUPS\",
  \"group_filter_type\": \"EQUALS\",
  \"value\": \"$TEST_GROUP\",
  \"conditions\": {\"scopes\": []}
}"

USER_ID=$(curl -s -X POST "$BASE/api/v1/users?activate=true" -H "$AUTH" -H "content-type: application/json" -d "{
  \"profile\": {\"firstName\": \"Sso\", \"lastName\": \"Admin\", \"email\": \"$TEST_EMAIL\", \"login\": \"$TEST_EMAIL\"},
  \"credentials\": {\"password\": {\"value\": \"$TEST_PASSWORD\"}}
}" | python3 -c "import json,sys;print(json.load(sys.stdin)['id'])")
curl -s -X PUT "$BASE/api/v1/groups/$GROUP_ID/users/$USER_ID" -H "$AUTH"

echo "issuer: https://${OKTA_ORG_DOMAIN}/oauth2/${AUTH_SERVER_ID}"
echo "rolesClaimName: groups"
```

Verified live end to end against a real Okta org: app, authorization-server claim (an identical `groups`/`IDENTITY` claim from this session's earlier testing was already present), group, user, and group assignment (all cleaned up after). Note: Cognito-style usernames with hyphens work fine, but a repeat create against an email already in use surfaces as the confusing `InvalidParameterException: Username should be an email` rather than a duplicate error — if you hit that, the email is already taken, not malformed.

#### Zitadel

```bash
# --- variables ---
ZITADEL_DOMAIN="https://your-zitadel-instance.example.com"
ZITADEL_PAT="<personal access token with a role that can manage projects>"
CALLBACK_URL="https://your-hub.example.com/api/v1/auth/sso/callback"
PROJECT_NAME="boss-sso"
APP_NAME="boss-sso-web"
ROLE_KEY="admin"
FLAT_CLAIM="boss_roles"
TEST_USERNAME="sso-admin"
TEST_EMAIL="sso-admin@yourcompany.com"
TEST_PASSWORD="ChangeMe12026xq!"

AUTH="authorization: Bearer ${ZITADEL_PAT}"

PROJECT_ID=$(curl -s -X POST "$ZITADEL_DOMAIN/management/v1/projects" -H "$AUTH" -H "content-type: application/json" \
  -d "{\"name\": \"$PROJECT_NAME\"}" | python3 -c "import json,sys;print(json.load(sys.stdin)['id'])")

# projectRoleAssertion is required for roles to appear on tokens at all
curl -s -X PUT "$ZITADEL_DOMAIN/management/v1/projects/$PROJECT_ID" -H "$AUTH" -H "content-type: application/json" \
  -d "{\"name\": \"$PROJECT_NAME\", \"projectRoleAssertion\": true}"

curl -s -X POST "$ZITADEL_DOMAIN/management/v1/projects/$PROJECT_ID/roles" -H "$AUTH" -H "content-type: application/json" \
  -d "{\"roleKey\": \"$ROLE_KEY\", \"displayName\": \"Admin\"}"

# idTokenUserinfoAssertion is what matters for role mapping: it puts the Action's flattened claim (below)
# on the ID token itself, not only userinfo/introspection. idTokenRoleAssertion is NOT needed — it only
# asserts Zitadel's native nested roles claim, which boss can't parse anyway (see Role sync below).
APP_JSON=$(curl -s -X POST "$ZITADEL_DOMAIN/management/v1/projects/$PROJECT_ID/apps/oidc" -H "$AUTH" -H "content-type: application/json" -d "{
  \"name\": \"$APP_NAME\",
  \"redirectUris\": [\"$CALLBACK_URL\"],
  \"responseTypes\": [\"OIDC_RESPONSE_TYPE_CODE\"],
  \"grantTypes\": [\"OIDC_GRANT_TYPE_AUTHORIZATION_CODE\"],
  \"appType\": \"OIDC_APP_TYPE_WEB\",
  \"authMethodType\": \"OIDC_AUTH_METHOD_TYPE_POST\",
  \"accessTokenType\": \"OIDC_TOKEN_TYPE_BEARER\",
  \"idTokenUserinfoAssertion\": true
}")
CLIENT_ID=$(echo "$APP_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin)['clientId'])")
CLIENT_SECRET=$(echo "$APP_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin)['clientSecret'])")
echo "client id: $CLIENT_ID"
echo "client secret: $CLIENT_SECRET"

# flatten Zitadel's nested project-roles claim into a plain array via a Complement Token / Pre Userinfo
# creation Action — combined with idTokenUserinfoAssertion above, this reaches the ID token
ACTION_ID=$(curl -s -X POST "$ZITADEL_DOMAIN/management/v1/actions" -H "$AUTH" -H "content-type: application/json" -d "{
  \"name\": \"flattenBossRoles\",
  \"script\": \"function flattenBossRoles(ctx, api) {\\n  if (ctx.v1.user.grants == undefined || ctx.v1.user.grants.count == 0) { return; }\\n  let roles = [];\\n  ctx.v1.user.grants.grants.forEach(grant => { grant.roles.forEach(role => { roles.push(role); }); });\\n  api.v1.claims.setClaim('$FLAT_CLAIM', roles);\\n}\",
  \"timeout\": \"10s\",
  \"allowedToFail\": true
}" | python3 -c "import json,sys;print(json.load(sys.stdin)['id'])")

# flowType 2 = Complement Token, triggerType 4 = Pre Userinfo creation
curl -s -X POST "$ZITADEL_DOMAIN/management/v1/flows/2/trigger/4" -H "$AUTH" -H "content-type: application/json" \
  -d "{\"actionIds\": [\"$ACTION_ID\"]}"

USER_ID=$(curl -s -X POST "$ZITADEL_DOMAIN/v2/users/human" -H "$AUTH" -H "content-type: application/json" -d "{
  \"username\": \"$TEST_USERNAME\",
  \"profile\": {\"givenName\": \"Sso\", \"familyName\": \"Admin\"},
  \"email\": {\"email\": \"$TEST_EMAIL\", \"isVerified\": true},
  \"password\": {\"password\": \"$TEST_PASSWORD\", \"changeRequired\": false}
}" | python3 -c "import json,sys;print(json.load(sys.stdin)['userId'])")

curl -s -X POST "$ZITADEL_DOMAIN/management/v1/users/$USER_ID/grants" -H "$AUTH" -H "content-type: application/json" \
  -d "{\"projectId\": \"$PROJECT_ID\", \"roleKeys\": [\"$ROLE_KEY\"]}"

echo "issuer: $ZITADEL_DOMAIN"
echo "rolesClaimName: $FLAT_CLAIM"
```

This exact project/app/Action shape was built and live-verified against a real Zitadel instance this session (`projectRoleAssertion`, `idTokenUserinfoAssertion`, and the Pre Userinfo creation Action together — see Role sync below for how that was confirmed end to end).

#### Authentik

```bash
# --- variables ---
AUTHENTIK_URL="https://authentik.yourcompany.com"
AUTHENTIK_TOKEN="<API token for a user with admin access>"
CALLBACK_URL="https://your-hub.example.com/api/v1/auth/sso/callback"
PROVIDER_NAME="boss-sso"
APP_SLUG="boss-sso"
TEST_GROUP="boss-admins"
TEST_USERNAME="sso-admin"
TEST_EMAIL="sso-admin@yourcompany.com"
TEST_PASSWORD="ChangeMe!2026Xq"

AK="$AUTHENTIK_URL/api/v3"
AUTH="authorization: Bearer $AUTHENTIK_TOKEN"

# reuse the default flows + signing key every authentik install ships with
AUTH_FLOW=$(curl -s "$AK/flows/instances/?slug=default-provider-authorization-implicit-consent" -H "$AUTH" | python3 -c "import json,sys;print(json.load(sys.stdin)['results'][0]['pk'])")
INVAL_FLOW=$(curl -s "$AK/flows/instances/?slug=default-provider-invalidation-flow" -H "$AUTH" | python3 -c "import json,sys;print(json.load(sys.stdin)['results'][0]['pk'])")
SIGN_KEY=$(curl -s "$AK/crypto/certificatekeypairs/?name=authentik+Self-signed+Certificate" -H "$AUTH" | python3 -c "import json,sys;print(json.load(sys.stdin)['results'][0]['pk'])")
SCOPE_OPENID=$(curl -s "$AK/propertymappings/provider/scope/?managed=goauthentik.io/providers/oauth2/scope-openid" -H "$AUTH" | python3 -c "import json,sys;print(json.load(sys.stdin)['results'][0]['pk'])")
SCOPE_EMAIL=$(curl -s "$AK/propertymappings/provider/scope/?managed=goauthentik.io/providers/oauth2/scope-email" -H "$AUTH" | python3 -c "import json,sys;print(json.load(sys.stdin)['results'][0]['pk'])")
SCOPE_PROFILE=$(curl -s "$AK/propertymappings/provider/scope/?managed=goauthentik.io/providers/oauth2/scope-profile" -H "$AUTH" | python3 -c "import json,sys;print(json.load(sys.stdin)['results'][0]['pk'])")

# custom scope mapping: group membership as a 'groups' claim
GROUPS_MAPPING=$(curl -s -X POST "$AK/propertymappings/provider/scope/" -H "$AUTH" -H "content-type: application/json" -d '{
  "name": "boss-groups",
  "scope_name": "groups",
  "expression": "return {\"groups\": [g.name for g in request.user.ak_groups.all()]}"
}' | python3 -c "import json,sys;print(json.load(sys.stdin)['pk'])")

# include_claims_in_id_token is what puts the groups claim on the ID token itself, not only userinfo
PROVIDER_JSON=$(curl -s -X POST "$AK/providers/oauth2/" -H "$AUTH" -H "content-type: application/json" -d "{
  \"name\": \"$PROVIDER_NAME\",
  \"authorization_flow\": \"$AUTH_FLOW\",
  \"invalidation_flow\": \"$INVAL_FLOW\",
  \"client_type\": \"confidential\",
  \"grant_types\": [\"authorization_code\", \"refresh_token\"],
  \"redirect_uris\": [{\"matching_mode\": \"strict\", \"url\": \"$CALLBACK_URL\"}],
  \"property_mappings\": [\"$SCOPE_OPENID\", \"$SCOPE_EMAIL\", \"$SCOPE_PROFILE\", \"$GROUPS_MAPPING\"],
  \"signing_key\": \"$SIGN_KEY\",
  \"include_claims_in_id_token\": true
}")
CLIENT_ID=$(echo "$PROVIDER_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin)['client_id'])")
CLIENT_SECRET=$(echo "$PROVIDER_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin)['client_secret'])")
PROVIDER_PK=$(echo "$PROVIDER_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin)['pk'])")
echo "client id: $CLIENT_ID"
echo "client secret: $CLIENT_SECRET"

curl -s -X POST "$AK/core/applications/" -H "$AUTH" -H "content-type: application/json" \
  -d "{\"name\": \"boss SSO\", \"slug\": \"$APP_SLUG\", \"provider\": $PROVIDER_PK}"

GROUP_PK=$(curl -s -X POST "$AK/core/groups/" -H "$AUTH" -H "content-type: application/json" -d "{\"name\": \"$TEST_GROUP\"}" | python3 -c "import json,sys;print(json.load(sys.stdin)['pk'])")

USER_PK=$(curl -s -X POST "$AK/core/users/" -H "$AUTH" -H "content-type: application/json" -d "{
  \"username\": \"$TEST_USERNAME\", \"email\": \"$TEST_EMAIL\", \"name\": \"Sso Admin\", \"is_active\": true
}" | python3 -c "import json,sys;print(json.load(sys.stdin)['pk'])")
curl -s -X POST "$AK/core/users/$USER_PK/set_password/" -H "$AUTH" -H "content-type: application/json" -d "{\"password\": \"$TEST_PASSWORD\"}"
curl -s -X PATCH "$AK/core/groups/$GROUP_PK/" -H "$AUTH" -H "content-type: application/json" -d "{\"users\": [$USER_PK]}"

echo "issuer: $AUTHENTIK_URL/application/o/$APP_SLUG/"
echo "rolesClaimName: groups"
```

`include_claims_in_id_token` and the `groups` scope-claim mapping shape were both verified live against a real Authentik instance this session — with the setting on, the mapped role resolved correctly end to end (see Role sync below).

Enable and Require unlock once the domain is verified. Unchecking **Enable SSO sign-in** keeps the configuration but blocks SSO sign-ins and callbacks. Changing the issuer unlinks previously linked SSO accounts (members re-link on their next SSO sign-in). Removing the provider deletes the configuration, unlinks accounts, and reverts members to password sign-in.

## Outbound request guard

An organization chooses the issuer URL, and the discovery document of that issuer names the token, userinfo and JWKS endpoints. Each request of the hub to one of these URLs goes through one guarded fetch (`createGuardedFetch`, `apps/api/src/common/egress/`, a shared module that names no SSO type). The SSO scope around it is in `apps/api/src/auth/sso-egress/`. The SSO plugin and its OAuth helpers call the global `fetch` and take no fetch option, so `createSsoEgressGuard` puts a function in front of the global `fetch` that reads an `AsyncLocalStorage` scope. Inside the scope a request goes to the guarded fetch. Outside the scope it goes to the original `fetch`, so no other request of the hub changes. Two places open the scope: the discovery of `SSO_OIDC_DISCOVERY` (the save, the connection test and SSO Bootstrap) and `AuthController.handleAuth` for the `/sign-in/sso` and `/sso/` routes (the sign-in start and the callback).

The guarded fetch applies these rules:

- **URL.** HTTPS only, port 443 only (`SSO_EGRESS_ALLOWED_PORTS` adds ports), no user name or password, and a DNS name as the host. An IP address in any spelling is refused, because the URL parser turns the decimal, hex and octal forms into the dotted form first.
- **Addresses.** The hub resolves the host one time, at connect time, inside the `lookup` function of the connection. It refuses the request when any address is loopback, private, link local, carrier grade NAT, unique local, multicast, reserved, a documentation range, an IPv4-mapped form of one of these, or in `EGRESS_DENY_CIDRS`. The connection then uses the addresses of that same answer, so a second DNS answer cannot move it. The hostname stays in the TLS server name, the certificate check and the `Host` header.
- **Certificates.** The request sets `rejectUnauthorized`, so `NODE_TLS_REJECT_UNAUTHORIZED=0` in the environment does not turn the certificate check off for these requests. Only the dev and CI auth bypass does.
- **Redirects.** None is followed. A 3xx response is a failure.
- **Limits.** 3 seconds to connect, 8 seconds in total, and a body of 256 KiB at most. Discovery takes a JSON content type only.
- **Headers.** No cookie leaves the hub. Discovery sends no `Authorization` header. The token and userinfo calls of a sign-in keep theirs.

An origin in `BASE_URL`, `WEB_BASE_URL` or `BETTER_AUTH_TRUSTED_ORIGINS` skips the URL and address rules and keeps the redirect rule and the limits. This is how a self-hosted install reaches an identity provider on a private address or another port. The dev and CI auth bypass (`resolveAuthBypassPolicy().relaxOrigins`) skips them for each origin, which lets the local Dex issuer use plain http. The bypass cannot turn on when `NODE_ENV` is `production`.

A refused request writes one warning line with the purpose, the origin of the target (no credentials, path or query), the reason, and the organization, the user and the request id of the request. The caller never gets the reason: each discovery failure answers `400` with `The issuer could not be verified.`, and the connection test reports the same text. A static check of the issuer text keeps its own message (`OIDC issuer must use HTTPS`, the Microsoft Entra multi-tenant note), because it reads no network state.

The scope covers the requests of the plugin only. Hub code that the plugin calls back inside an SSO route (provisioning with its plugin events, the sign-in record, the mail senders) leaves the scope: `createAuthClient` passes each callback of the host through its `wrapHostCallback` option one time, and the hub sets that option to `outsideSsoEgressScope`. A new callback option fails the build of `packages/auth` until `wrapHostCallbacks` lists it. `run` refuses each scope with `SsoEgressUnavailableError` (a `500`) when the global `fetch` is no longer the function that the guard installed, so code that replaces it stops SSO and cannot open the hub. The hub writes one error line for the fault and a warning for each refused scope, and the save path does not count it as a failed discovery of the organization.

**Operator action.** The built-in rules do not know the public addresses of your own infrastructure. Set `EGRESS_DENY_CIDRS` to those ranges. A production hub with an empty list writes a warning at start. Set `SSO_RESERVED_DOMAINS` and `SSO_RESERVED_ISSUERS` as well when the identity provider of your staff or one of your email domains is not on the provider of the operator organization.

`SsoDiscoveryBudget` (`apps/api/src/organizations/sso/sso-discovery-budget.ts`) gives each organization and each user 10 discoveries in an hour. Five failed discoveries in 15 minutes stop further ones for 15 minutes. `SsoProviderWriteThrottle` (`apps/api/src/organizations/sso/sso-provider-write-throttle.ts`) allows 30 saves in an hour for each organization and each user. `OrganizationSsoService` counts a save or a connection test right after its `organization:configure-sso` check, so a request whose body request validation refuses (`400`) or that comes from a caller without the permission (`403`) uses no budget. A request that the service refuses after the count, such as a save with a consumer email domain or a connection test before a provider exists, uses budget as before. Connection tests draw on their own organization and user budgets of 10 discoveries an hour, and on their own request counters of 30 an hour, so they never spend what saves need. They share the failure lockout with saves. A spent budget or the failure lockout answers `429`, and the answer states the real limit and window in `rateLimit` and the seconds to wait in `Retry-After`. The budgets fail open when Redis is down, like the other throttles of the hub, and the auth bypass turns them off.

The event log gets a row `sso-provider.created` or `sso-provider.updated` for a save and `sso-provider.discovery-failed` for a failed discovery. Each row holds the actor, the provider id and the origin of the issuer. When the hub refuses a save or connection test of a caller with `organization:configure-sso` with `429`, it writes one `organization.configure-sso` row with the outcome `FAILED` and the error code `429:ThrottlerException`. The first request of a window that the save or connection-test request counter (30 an hour) refuses also writes one `sso-provider.throttled` row for the counter that refused (`organization` or `user`), with the purpose, the limit and the window, and a later refusal of the same window writes none. A refusal by the discovery budget or by the failure lockout writes only the `organization.configure-sso` row. During the lockout, `Retry-After` is the longest time left among the locked counters.

## Domain verification

A provider cannot sign anyone in until its owner proves control of the email domain. The card shows a TXT record to publish at `_hydraos-sso.<domain>` with the value `hydraos-sso-verification=<token>`. The token is 32 random bytes (hex) generated per provider and stored in `SsoProvider.domainVerificationToken`; it is not a secret. **Verify domain** calls `POST /organizations/sso-provider/verify-domain`, which makes one DNS TXT lookup through the injectable `SSO_DOMAIN_TXT_RESOLVER` port (`apps/api/src/organizations/sso/sso-domain-txt-resolver.ts`: Node's resolver, 3s per query, 5s overall) and answers `verified`, `pending` (with the record to publish) or `failed` (with a reason). Chunked TXT strings are joined before comparison; multiple TXT records at the name are all considered, so several installs can share one email domain by publishing one value each. Set `SSO_VERIFICATION_LABEL` (a single DNS label, default `_hydraos-sso`) to give an install its own record name. The route is rate-limited to 6 requests/min per organization, and its `429` answer states the limit, the window and the time left in `rateLimit` and `Retry-After`.

- An unverified provider cannot be enabled or required (`400`), is not offered by the domain-check endpoint, and is rejected at sign-in start, at the callback and at account creation. No JIT, no linking. A provider that is off is rejected at the same three places.
- Uniqueness applies to verified domains only (partial unique index `SsoProvider_verified_domain_key`). Unverified claims may coexist; they never block another organization. When an organization verifies a domain, every other claim on that exact domain loses its verification, is disabled and not required, and reports `superseded` until its owner verifies again.
- A first save, and a save that changes the domain, is not refused when another organization holds the verified claim on that exact domain: a DNS proof decides the owner, and a refusal would let a stale claim lock the real owner out. The save writes a warning line and an event log row `sso-provider.claim-contested` (`SsoClaimRules.verifiedHolderElsewhere`, `apps/api/src/organizations/sso/sso-claim-rules.ts`).
- The operator organization reserves the domain and the issuer of its provider. One definition serves the exemption and the reserved claims: the organization with the `isInstanceOperator` flag, or the one that `HYDRAOS_OPERATOR_ORG_ID` names. `SSO_RESERVED_DOMAINS` and `SSO_RESERVED_ISSUERS` add to them, and so do `HYDRAOS_BOOTSTRAP_SSO_DOMAIN` and `HYDRAOS_BOOTSTRAP_SSO_ISSUER`, which name the operator provider before the seed writes it. Another organization gets `400` on a save, on a verification and on a connection test that holds a reserved domain, a subdomain or a parent of one, or a reserved issuer, and the connection test then sends no request. Issuers are compared as origin plus path, with no trailing dot on the host, so another tenant of a shared identity provider host stays allowed. An install whose operator signs in through an issuer that every tenant shares (for example `https://accounts.google.com`) closes that issuer to the other organizations.
- The hub asks the same rule again at sign-in start, at the callback and at account creation (`isSsoClaimRefused` of `createAuthClient`, wired to `SsoClaimRules.refusalFor` in `apps/api/src/auth/auth-client.module.ts`). A provider that held its claim before the claim became reserved signs no one in and links no account: the answer is `403` "SSO sign-in is not available for this provider", with a warning line that names the provider and the organization. The row stays, so its owner can change the domain or the issuer.
- A refused claim writes a warning line and an event log row `sso-provider.claim-refused` with the actor, the reason, the domain and the origin of the issuer. The line also holds the request id.
- Changing the domain resets verification, rotates the token, turns SSO off and unlinks the provider's accounts. Deleting the provider frees the claim.
- A verified domain never takes over a user row that existed before the sign-in. The account gate (`assertSsoAccountCreationAllowed`, `packages/sso/src/sso-account-gate.ts`) links an existing user only for a live member of the organization, also when the user has no account at all. A pending invitation does not link a user row from before the sign-in: the gate refuses it with the link message, writes no account row and leaves the invitation pending. The user accepts the invitation from a normal sign-in, and SSO links on the next sign-in. Only the row that the sign-in itself made (younger than a minute, with no membership and no session) joins through the domain match, invited or not. An SSO-only user whose account rows were removed has no sign-in method left: the user resets a password first, accepts the invitation, then signs in with SSO.
- Verification is not re-checked later, and a verified provider keeps working after the record is removed.
- Consumer email domains (gmail.com, outlook.com, etc. — `apps/api/src/organizations/sso/consumer-email-domains.ts`) and bare public suffixes (com, co.uk) are rejected.
- When several providers match an email, sign-in uses the longest verified domain; the sign-in hook pins that provider's id into the request so better-auth cannot pick another claim for the same domain.

## Login UX

The login page has a **Sign in with SSO** option that asks for the work email and redirects to the matching provider. Entering an email and leaving the field also auto-switches the form to SSO when the domain has SSO enabled, via a public domain-check endpoint (rate-limited to 20 requests/min per IP, with the same `429` answer: `rateLimit` and `Retry-After`). SSO sign-in initiation is rate-limited to 5 requests/min per IP.

## Required mode

Checking **Require SSO** (SSO must be enabled first) enforces:

- Password sign-in is blocked only for members whose email domain matches the organization's SSO domain.
- Organization Owners are always exempt — password sign-in stays available as the break-glass path. [Strict mode](#strict-mode) removes this exemption.
- Password reset is blocked for the same blocked users.
- JIT-provisioned users get no credential (password) account.
- API-key authentication is never affected.
- The app's own mandatory-2FA-enrollment gate (`apps/web/src/hooks/use-requires-two-factor-setup.ts`) exempts members with no password credential, since there is nothing to confirm on the setup screen; their IdP sign-on policy is what enforces MFA for them instead (see the Okta note above).

## Strict mode

Strict mode is an option of a provider that has **Require SSO** on. It changes four rules of required mode:

1. **The password exemption is one account.** Under `required`, each Owner keeps password sign-in. Under strict mode, only the break-glass account of the provider keeps it.
2. **A request needs a session of the provider.** Under `required`, the hub checks only how a person signs in. Under strict mode, the hub also checks each request in the organization.
3. **A provisioning error gives no session.** See [JIT provisioning](#jit-provisioning).
4. **The provider cannot be strict without a break-glass account.** The route refuses that state.

Three columns of `SsoProvider` hold the mode. `strict` turns it on. `breakGlassUserId` is the id of the one user who keeps password sign-in. It has no foreign key: an id that names no user exempts nobody. `demoteOnMissingClaim` is the demotion option of [Role sync](#role-sync-idp-role-claim-mapping). It does not depend on `strict`.

Two gates apply the mode:

- **Password sign-in and password reset.** `rejectSsoRequiredPasswordAuth` (`packages/sso/src/sso-required-gate.ts`) is the one gate for `required` and for strict mode. It selects the providers by email domain, as before. For a member of an organization whose matching provider is strict, the only exempt user is the one that `breakGlassUserId` names. An owner-capable role does not exempt that member. A strict membership that does not exempt the user blocks the sign-in, also when the user is an Owner of another organization with `required` on the same domain.
- **Each request with an organization identity.** `assertStrictSsoSession` (`apps/api/src/auth/identity-guards.ts`) runs in `UnifiedIdentityGuard` after the membership check and the ban check. The guard reads the strict, enabled and verified provider of the active organization (`AuthRepository.findStrictSsoGate`, three columns, one query beside the member query). The request passes when the session carries the `providerId` of that provider (see [Session provenance](#session-provenance)), or when the user is the break-glass account. A session of the provider passes only when its `createdAt` is not earlier than `sessionsValidFrom` of the provider: a save that changes the issuer sets that time to now, and a provider that is deleted and created again gets a new time, so a session from an earlier issuer does not pass with the same `providerId`. Each other session gets this answer, and the guard resolves no permissions for it:

```json
{
  "statusCode": 403,
  "message": "This organization requires sign-in through its SSO provider",
  "error": "SSO_SESSION_REQUIRED"
}
```

```mermaid
flowchart TD
  A[Request with a session, active organization O] --> B{O has a strict, enabled, verified provider?}
  B -- no --> C[Membership, ban and permission checks of today]
  B -- yes --> D{Session carries the provider id of O and started at or after sessionsValidFrom?}
  D -- yes --> C
  D -- no --> E{User is the break-glass account of the provider?}
  E -- yes --> C
  E -- no --> F[403 SSO_SESSION_REQUIRED]
```

The session gate is at the request and not at sign-in, so it also refuses a session that is older than the mode, a session of the provider of another organization, and a session of a member whose email is outside the provider domain. That member has no access to the strict organization and keeps the access to each other organization. The web app shows a notice with a **Sign in with SSO** button when it gets this answer.

What the session gate does not close:

- **Session-only routes.** The list of organizations, the switch of the active organization and the invitation list of a user have no organization identity. They answer for each session, so a person can always move to another organization.
- **API keys.** An API key has no session and does not go through the SSO gates. A key keeps its access when its owner cannot sign in.

The break-glass account:

- It is one live member of the organization with an owner-capable role, no active ban and a password. Only an Owner can name it or change it.
- The route reads the permissions of the role of the account as the guard reads them for a caller: the role is owner-capable when it holds each tenant permission. A role that also holds a permission outside the catalog of the hub (its `assignedRoleId` is null in the API) passes, so the account that can turn strict mode on can also be the break-glass account.
- The settings card lists the members whose role is an owner-capable role of the catalog, and the signed-in user (marked `(you)`) when that user holds each permission of the catalog. The member list gives no role id for a role outside the catalog, so the card cannot list another owner with such a role: that owner signs in and names the own account, or an owner sets `breakGlassUserId` through the API. The route checks the account on the save in each case.
- The gates exempt it by name. They do not check its role again at a request. If the account leaves the organization, it exempts nobody: name another account first.
- Give the account a second factor. The hub does not require one.
- Each password sign-in of the account, with or without a second factor, writes one event log row in the organization of the provider with the action key `sso-provider.break-glass-signed-in` and one warning log line. The row does not depend on the organization in which the session starts. The write is best effort: a failed write does not block the sign-in.
- Each sign-in through a provider writes one event log row with the action key `session.signed-in`, the signed-in user as the actor and the metadata `mechanism: sso` and `ssoProviderId`. The row goes to the organization of the provider, whichever organization the session starts in. A provider with no organization, or one whose organization cannot be read, records the row in the organization in which the session starts, and a sign-in with neither writes no row. The write is best effort: a failed write does not block the sign-in. The break-glass row is for password sign-ins only. A sign-in that the hub refuses writes no such row.

Rules of `PUT /organizations/sso-provider` for the three options. Each field is optional, and an omitted field keeps the stored value:

| State or change                                                                                                                       | Answer                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `strict` true on a domain that is not verified                                                                                        | `400`                                                                                                                                      |
| `strict` true with `required` false                                                                                                   | `400` `Require SSO must be on to turn on strict mode`                                                                                      |
| `strict` true with no break-glass account                                                                                             | `400` `Strict mode needs a break-glass account`                                                                                            |
| A new break-glass account, or `strict` turns on, and the account is not an Owner with a password and no active ban                    | `400` `The break-glass account must be an owner of this organization who has a password`                                                   |
| A change of `strict` or of `breakGlassUserId` by a caller who is not an Owner                                                         | `403` `Only an owner can change strict mode or the break-glass account`                                                                    |
| A change of the issuer, the client credentials, `exactDomain` or the roles claim of a strict provider by a caller who is not an Owner | `403` `Only an owner can change the identity provider, client credentials, domain, domain match mode, or roles claim of a strict provider` |
| `demoteOnMissingClaim` true with no roles claim name or no default role                                                               | `400` `Demotion needs a roles claim name and a default role`                                                                               |
| A change of `demoteOnMissingClaim` by a caller who cannot assign the default role                                                     | `403`                                                                                                                                      |
| `DELETE /organizations/sso-provider` of a strict provider by a caller who is not an Owner                                             | `403` `Only an owner can remove a strict SSO provider`                                                                                     |

The identity provider row and the `DELETE` row give the answer for a caller who holds `organization:manage-identity-provider`. A caller without it gets the permission `403` of the rule at the top of this page, because the route asks for that permission before the owner check of a strict provider.

The settings card disables the control of each of these owner-only changes, and `Enable SSO sign-in` and `Require SSO` while strict mode is on, for a caller whose role of the catalog is not owner-capable; a caller with a managed role, or with a role that the card cannot read, keeps the controls and the route decides.

Each `PUT` writes one log line that names the provider, the organization and the actor. The line of a first configuration says `created`. The line of a later save says `updated`, and `changed=` lists the names of the fields that the save changed (`issuer`, `domain`, `exactDomain`, `rolesClaimName`, `defaultRoleId`, `enabled`, `required`, `strict`, `breakGlassUserId`, `demoteOnMissingClaim`, `clientId`, `clientSecret`), or `none`. Each line holds the issuer and the domain, and a save that changes one of them adds `previousIssuer` or `previousDomain` with the old value. The line of a `DELETE` holds the issuer and the domain of the removed provider. No line holds the client secret, the verification token or the stored OIDC config. The event log row of these routes (`organization.configure-sso`) holds the method and the path, not the changed fields.

A change of the domain resets the verification, so it also turns strict mode off. For that reason a change of the domain of a strict provider by a caller who is not an Owner gets the `403` of the `strict` row, `Only an owner can change strict mode or the break-glass account`: the route checks that change before it checks the identity provider fields. A provider that another organization displaces loses `strict` with `enabled` and `required`. The `409` rule for concurrent saves (see [JIT provisioning](#jit-provisioning)) covers the three options: a save that kept `strict` off does not land after another save turned it on.

### Offboarding an owner

The role sync never changes an owner-capable member, so an Owner who leaves needs these steps:

1. Remove the person at the identity provider.
2. As an Owner, revoke the owner access of the person or remove the member in the hub.
3. Remove the API keys of the person. An API key does not go through the SSO gates.
4. If the person is the break-glass account, name another Owner as the break-glass account first.

## Account linking

An SSO account is created (new user or link to an existing one) only when the provider's domain is verified and the user's email matches the domain rule of the provider (`domainMatches`, `packages/sso/src/sso-gate.ts`; the admin OIDC login uses exact matching). The rule has two modes. With `exactDomain` off, the default, it is a suffix match: the domain itself or a subdomain of it. With `exactDomain` on, only the domain itself matches. An existing user is linked only when, in addition, the IdP asserts `email_verified`, the local email is verified, and the user is a member of the provider's organization. An invitation alone does not link an existing user: the user accepts it from a normal sign-in first. Otherwise the SSO login is rejected with guidance to sign in with the password and link SSO from account settings. The domain checks, and the acceptance step, are what keep an organization from taking over accounts by inviting an address on a domain it does not control (`packages/auth/src/__test__/sso-domain-claim.test.ts`).

The mode applies in each of the six places that call `domainMatches`: the provider lookup of a domain-routed sign-in, the account gate, the required-mode gate, JIT provisioning, the role lock of a member, and the domain check of the login page. Each caller passes the provider row, not a bare domain string. The hub also answers `404` for a domain-routed sign-in (a body with an email or a domain and no `providerId`) that resolves to no provider. Without that answer, `@better-auth/sso` runs its own suffix lookup, which does not know `exactDomain`, and can select a provider that the rule excludes.

## JIT provisioning

New users signing in through SSO are provisioned by boss's own membership service (`apps/api/src/auth/sso-provisioning.service.ts`). A pending invitation for the email of a new user (a row that this sign-in made) is auto-accepted and grants the invitation's role; an existing user accepts the invitation from a normal sign-in before SSO links the account. Without an invitation, a new user whose email matches the domain rule of the provider joins the organization; anyone else is rejected as not eligible for SSO sign-up. The service reads the domain rule and the default role from the provider row, not from the sign-in payload.

The role of a first join comes from the first source that applies:

1. The role of the pending invitation.
2. The role that a claim value maps to (see [Role sync](#role-sync-idp-role-claim-mapping)).
3. The default role of the provider (`SsoProvider.defaultRoleId`).
4. The system Member role.

```mermaid
flowchart TD
  A[First SSO sign-in of a new user, no membership] --> B{Pending invitation?}
  B -- yes --> C[Role of the invitation]
  B -- no --> D{Email domain matches the provider rule?}
  D -- no --> E[No membership]
  D -- yes --> F{A claim value maps to a role?}
  F -- yes --> G[Mapped role]
  F -- no --> H{Provider has a default role?}
  H -- no --> I[System Member role]
  H -- yes --> J{Role is in the catalog and not owner-capable?}
  J -- yes --> K[Default role of the provider]
  J -- no --> E
```

Rules for the default role:

- **Who can set it.** `PUT /organizations/sso-provider` needs `organization:configure-sso`. A new default role must be a role of the organization (`400` if not) and must pass `RbacService.assertRoleAssignableBy` for the caller: the caller holds each permission of the role, and the role is never owner-capable (`403` if not). An unchanged default role and a cleared one (`defaultRoleId: null`) need no check.
- **Who can change the identity provider.** A caller who cannot assign the stored default role gets `403` on a change of the issuer, the client credentials, the domain, `exactDomain` or the roles claim. Without this rule, that caller could point the provider at an IdP of their own, sign in a new account, and get the role. The caller can send `defaultRoleId: null` in the same request. A stored default role that is gone from the catalog counts as a role that the caller cannot assign.
- **Concurrent saves.** A save writes only while the provider row still holds the values that its checks read: `enabled`, `required`, the issuer, the client configuration, the domain and its verification time, `exactDomain`, the roles claim, the default role, `strict`, `breakGlassUserId` and `demoteOnMissingClaim`. A save that loses to another save or to a delete answers `409` and writes nothing. A delete follows the same rule: it removes the provider only while the row still holds those values. Two requests can thus not combine a new issuer from one with a default role that the other kept without a check. A save from a stale read can also not turn sign-in on again after another save turned it off.
- **Archive guard.** A custom role that a provider names as its default role cannot be archived (`RbacService.archiveCustomRole`). Change the default role of the provider first.
- **A default role that is not usable at sign-in.** The service reads the default role of the provider and the role itself again inside the owner lock when it applies it, so a default role that a save changed or cleared a moment before does not apply. If the role is gone from the catalog or is owner-capable at that time, the service creates no membership and logs one warning, and the sign-in continues. It does not use the Member role in its place, because a default role can hold fewer rights than Member.
- **Members that exist.** The default role applies to a first join only. A later sign-in never moves a member to it. The `member.role-changed` event of a first join with the default role carries `ssoDefaultRole: true`.

A provisioning error is each error that `SsoProvisioningService.provision` throws: a database error, a role that is gone, or a demotion that cannot run. What it does to the sign-in depends on the provider:

- **A provider that is not strict.** The adapter (`createSsoProvisionUserAdapter`, `packages/sso/src/sso-account-gate.ts`) logs the error, and the sign-in continues.
- **A strict provider.** The adapter throws `403` with the code `SSO_PROVISIONING_FAILED` and the message `SSO sign-in could not be completed. Ask an administrator of your organization.` The browser gets no session cookie. `@better-auth/sso` creates the session row before it calls the adapter, so the after hook of the auth client deletes that row. A session of the same user that exists before the attempt stays. The user row and the SSO account link also stay.
- **A mode that the hub cannot read.** The adapter reads `strict` only after an error. If that read fails, the provider counts as strict.

Turning on exactDomain removes no member and no SSO link that exists. The account gate runs when an SSO account is created, not at each sign-in. A member on a subdomain keeps the membership and the linked account, but the login page no longer offers SSO for that email address, a domain-routed sign-in for it answers `404`, and required mode no longer blocks the password sign-in of that member. The role of that member is no longer locked, and `trySyncRoleOnExistingMember` no longer re-syncs it from the roles claim at a sign-in, so a role set by hand stays. Check for members on subdomains before you turn the option on.

## Session provenance

The server writes `ssoProviderId` on the `Session` row when an SSO callback creates the session. The value is the `providerId` of the provider, `org-<organizationId>`. A password session, a session that a second factor completes and a session older than the column have `null`.

No request writes the field. It is a session field with `input: false`, and `POST /api/v1/auth/update-session` answers `400` when the body gives it a value. The `session.create.before` hook in `packages/auth/src/index.ts` sets the field on each session create, so a value from any other source does not reach the row. `packages/auth/src/session-provenance.ts` resolves the provider from the OAuth `state` on the shared `/sso/callback` route. The hub serves only that callback: the per-provider OIDC callback and the SAML routes of the SSO plugin answer `404` (`UNSERVED_SSO_PROTOCOL_PATHS` in `packages/auth/src/replaced-built-in-routes.ts`, refused by the before hook, because `disabledPaths` matches concrete request paths and not route templates).

The value and `createdAt` stay for the life of the session. A session refresh moves `expiresAt` and `updatedAt` only. The column has no foreign key, and a deleted provider does not clear the stamp of its sessions.

The hub passes the value to the staff policy as `sessionProviderId`, with `sessionCreatedAt` (`sessionFactsOf` in `apps/api/src/common/authz/operator-audience.ts`). `ContextService` gives request code the same two facts.

```mermaid
sequenceDiagram
    participant B as Browser
    participant I as Identity provider
    participant A as Hub auth routes
    participant S as Session table
    participant G as Hub guard

    B->>A: POST /sign-in/sso
    A-->>B: authorization URL of the provider
    B->>I: sign in
    I-->>B: redirect to /sso/callback with code and state
    B->>A: GET /sso/callback
    Note over A: the request hook resolves the provider from the OAuth state
    A->>S: create the session with ssoProviderId
    Note over A,S: session.create.before sets the field on each create, null outside an SSO callback
    A-->>B: session cookie
    B->>A: POST /update-session with ssoProviderId
    A-->>B: 400
    B->>G: API request with the session cookie
    G->>S: read the session
    S-->>G: createdAt and ssoProviderId
    Note over G: staff policy candidate gets sessionProviderId and sessionCreatedAt
```

## Role sync (IdP role-claim mapping)

A provider can optionally carry a `rolesClaimName` (`SsoProvider.rolesClaimName`, nullable, opt-in) naming an ID-token claim whose value selects an internal organization role. `SsoRoleMapping` rows (`providerId`, `externalValue`, `internalRoleId`, unique per provider+value) map each asserted value to a role; the SSO settings card manages them through `listSsoRoleMappings` / `upsertSsoRoleMapping` / `deleteSsoRoleMapping` (`organization:configure-sso`). `SsoProvisioningService` re-reads the claim and re-applies the mapped role on every SSO sign-in, not only at first login, whenever the claim carries a mapped value — granting or changing a mapped role takes effect at the member's next sign-in. Removing a role or group assignment at the IdP (so the claim no longer resolves to a mapping) does not demote an existing member: `trySyncRoleOnExistingMember` simply returns without writing anything, leaving the member on their previously assigned role indefinitely. Change their role by hand in the members UI if the IdP side was removed deliberately, or turn on `demoteOnMissingClaim`.

With `demoteOnMissingClaim` on, an SSO sign-in in which no claim value gives a usable mapped role moves the member to the default role of the provider (`SsoProvider.defaultRoleId`). The `member.role-changed` event carries `demotedOnMissingClaim: true`. Demotion runs at sign-in only, so a removed claim takes effect at the next sign-in of the member.

- **Members that it covers.** The members that the role sync covers: a live member whose current role is in the catalog and is not owner-capable. An owner-capable member is never demoted (see [Offboarding an owner](#offboarding-an-owner)). A member of an `exactDomain` provider whose email is on a subdomain is not covered. A member who is on the default role stays as is.
- **When it does nothing.** The provider has no roles claim name or no mapping. For the operator organization of a deploy that sets `HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS`, the mappings exist from the create of the provider, so demotion applies from the first sign-in.
- **When it throws and changes no role.** The provider has no default role. The default role is gone from the catalog. The default role is owner-capable. The stored OIDC config does not list the claim name in `mapping.extraFields`: without that entry no claim reaches provisioning, and each sign-in would look like a missing claim. A thrown demotion is a provisioning error: a strict provider refuses the sign-in, and another provider logs it.
- **Before you turn it on.** Run the connection test until the role mapping status is `configured-and-verified`. An IdP that sends the claim in a form that the hub cannot read demotes each member at the next sign-in. The nested Zitadel roles claim below is such a form.

A caller can map a claim value only to a role that the caller could assign. `upsertSsoRoleMapping` runs `RbacService.assertRoleAssignableBy`, the check that invitations and service users use, so the caller must hold every permission of the target role (`403 Cannot grant permissions you do not hold` otherwise). On an update of an existing mapping to a different role, the caller must also be able to assign the role the mapping holds today (`findByExternalValue` reads it under the owner lock; a role that is archived or gone grants nothing and does not block the change). `upsertSsoRoleMapping` and `deleteSsoRoleMapping` refuse an API key with `403`, whatever its scope: the refusal sits in `OrganizationSsoService`, so the seed writes of the provider create and of `HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS` are not affected. `deleteSsoRoleMapping` takes the same stored-role check: it reads the mapping again under the owner lock, and the caller must be able to assign the role that the mapping holds (a role that is archived or gone does not block the delete), so a delete followed by a `PUT` is checked against both roles.

A claim value can map to an owner-capable role. Creating such a mapping needs an owner-capable actor (`403` otherwise). A `PUT` that writes the identity source needs `organization:manage-identity-provider` whatever the mappings are (the rule is at the top of this page). While any mapping targets an owner-capable role, a change of the issuer, domain, client ID, client secret, or roles claim name needs an owner-capable actor as well. The identity provider decides who can sign in as each member of the domain, so only a holder of `organization:manage-identity-provider` can set it, and only an owner-capable actor can change it while it can grant owner access. `SsoProvisioningService` promotes a member to a mapped owner-capable role at sign-in but never re-syncs a member who already holds one, so the IdP cannot demote an Owner.

better-auth's OIDC callback only forwards the fields named in `oidcConfig.mapping.extraFields` to `provisionUser`; it does not pass through the full userinfo response. `buildOidcConfig` (`apps/api/src/organizations/sso/organization-sso-provider.writer.ts`) sets `mapping.extraFields` to the configured `rolesClaimName` whenever one is set, so the claim reaches provisioning. A row can hold a roles claim name that its stored config does not forward. A save that writes `demoteOnMissingClaim` true for such a row, or keeps it true, writes the config again (`planUpdate` reads that state as a config change), and so does the boot seed for a row with demotion on. The route treats such a save as a change of the identity provider: it runs OIDC discovery and applies the checks of that change. A save that leaves demotion off does not write the config for this reason.

Whenever `oidcConfig.userInfoEndpoint` is set, `@better-auth/sso` extracts every `mapping.extraFields` entry exclusively from that endpoint's response — never from the ID token, even when the ID token actually carries the field. Several IdPs' userinfo endpoints omit a role/group claim that's only present on the ID token (Entra's `/oidc/userinfo` never returns the `roles` App Roles claim; AWS Cognito's `/oauth2/userInfo` never returns `cognito:groups` either), which would silently defeat role-claim mapping for them. `buildOidcConfig` omits `userInfoEndpoint` whenever a `rolesClaimName` is configured, which forces `@better-auth/sso` onto its ID-token decode-and-verify path instead, where `extraFields` reads the verified JWT payload. This applies regardless of IdP once role mapping is enabled for a provider, so a profile field that an IdP only populates via userinfo (not the ID token) — e.g. a profile picture — can go missing once that provider's role mapping is configured.

Entra's own App Roles feature supports assigning an app role to a security group instead of individual users, which still asserts the role through the regular `roles` ID-token claim. Group assignment requires Microsoft Entra ID P1 or higher; individual-user assignment does not. Customer-facing steps: [`apps/docs/content/organizations/single-sign-on.mdx`](../apps/docs/content/organizations/single-sign-on.mdx#sync-a-role-from-a-group-assigned-app-role).

`extractClaimValues` (`packages/sso/src/sso-role-mapping.ts`) only resolves a `rolesClaimName` claim that is a bare string or an array of strings; it does not flatten nested objects. Zitadel's native project-roles claim (`urn:zitadel:iam:org:project:roles`, or its `:<projectId>:roles` variant) is a nested object (`{"<role>": {"<orgId>": "<orgDomain>"}}`) and silently resolves to zero mapped roles if pointed at directly — not an error, just a no-op. Configure a Zitadel Action on the Complement Token flow's "Pre Userinfo creation" trigger that reads the user's project role grants and flattens them into a plain array claim via `api.v1.claims.setClaim(...)` (e.g. `boss_roles: ["admin"]`), and point `rolesClaimName` at that instead.

That action alone is not enough: because `buildOidcConfig` omits `oidcConfig.userInfoEndpoint` whenever `rolesClaimName` is configured (above), the app never calls Zitadel's userinfo endpoint once role mapping is on, so a "Pre Userinfo creation" action's output only reaches the app if it also lands on the ID token. Enable **Include user's profile info in the ID Token** (`idTokenUserinfoAssertion`) on the application's Token Settings — this applies the same trigger's claims to the ID token, not only to the userinfo and introspection responses. Zitadel's separate **User roles inside ID Token** (`idTokenRoleAssertion`) setting is not needed for this: it only asserts the native nested roles claim, which `extractClaimValues` still cannot parse. Verified live against a real Zitadel instance with only `idTokenUserinfoAssertion` enabled (no `idTokenRoleAssertion`): a raw token-endpoint response's decoded ID token carries the flattened `boss_roles` claim directly, with no call to `/oidc/v1/userinfo`; end to end through the app, the mapped role resolves correctly (`assignedRoleId` + `roleLockedByIdp`) and `test-connection`'s `roleMapping` diagnostic reports `configured-and-verified`.

## SSO Bootstrap

SSO Bootstrap is how the hub configures the SSO provider of the operator organization by itself. No person uses the SSO card, and no DNS record is necessary. On each start the hub runs the seed list of `apps/api/src/common/bootstrap/boot-seeds.ts`. In that list, `seedOperatorSsoProvider` (`apps/api/src/common/bootstrap/seed-operator-sso.ts`) comes after each seed that can create the operator organization: the operator bootstrap, the sandbox seed, and, in simulation posture, the seed of the simulation organization. That function calls `seedOperatorSso` (`apps/api/src/organizations/sso/operator-sso-seed.ts`), which uses the same provider writer and the same OIDC discovery as the REST API.

| Variable                              | Required          | Meaning                                                                                                                                                                                               |
| ------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HYDRAOS_BOOTSTRAP_SSO_ISSUER`        | turns the seed on | The OIDC issuer. It must use HTTPS.                                                                                                                                                                   |
| `HYDRAOS_BOOTSTRAP_SSO_CLIENT_ID`     | with the issuer   | The client id of the application at the IdP.                                                                                                                                                          |
| `HYDRAOS_BOOTSTRAP_SSO_CLIENT_SECRET` | with the issuer   | The client secret. The hub stores it encrypted.                                                                                                                                                       |
| `HYDRAOS_BOOTSTRAP_SSO_DOMAIN`        | with the issuer   | The email domain of the operator organization.                                                                                                                                                        |
| `HYDRAOS_BOOTSTRAP_SSO_ROLES_CLAIM`   | no                | The ID-token claim for role sync, for example `groups`.                                                                                                                                               |
| `HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS` | no                | A JSON object: claim value to role slug, for example `{"idp-admins":"admin"}`.                                                                                                                        |
| `HYDRAOS_BOOTSTRAP_SSO_EXACT_DOMAIN`  | no                | `true` or `false`. With `true`, a subdomain of the domain does not match. Unset keeps the stored value.                                                                                               |
| `HYDRAOS_BOOTSTRAP_SSO_DEFAULT_ROLE`  | no                | A role slug. A member that SSO provisions with no invitation and no mapped role gets this role. An unknown slug or an owner-capable role fails the seed before a write. Unset keeps the stored value. |

The operator organization is the one that `HYDRAOS_OPERATOR_ORG_ID` names. That variable is also required when the issuer or the role mappings are set.

If `HYDRAOS_BOOTSTRAP_SSO_ISSUER` and `HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS` are unset or empty, the seed does nothing. If only the role mappings are set, the seed writes role mappings and never the provider: see "Role mappings without an issuer". If the issuer is set and a required value is missing or malformed, the seed fails. A seed failure does not stop the hub. The hub logs one error line, continues to start, and the next start tries again. The seed has a time limit of 15 seconds. At the limit the hub logs one error line with the limit and the issuer host, and continues to start. In the mode with no issuer the line carries `role mappings only` in place of the issuer host. The limit does not cancel the work in progress: a seed that is slow, not blocked, can still write the provider after the hub started. The discovery request has its own limit of 10 seconds. The seed also fails if the organization row does not exist. The instance-operator bootstrap creates that row when `HYDRAOS_OPERATOR_ORG_ID` is set, including when the operator policy denies designation. The failure remains when that variable is unset.

If two replicas start at the same time, one creates the provider. The other one logs that and does nothing.

The seed is idempotent. On each start it does this:

- **No provider.** It runs OIDC discovery and creates the provider with the encrypted client secret and the roles claim. It marks the domain verified and enables the provider. `required` is false.
- **Same values.** If the issuer, client id, client secret, domain, and roles claim are equal to the stored values, and the stored client secret is encrypted, it writes nothing. A stored client secret that is not encrypted is written again, encrypted. A stored client secret that the hub cannot decrypt with its current `BETTER_AUTH_SECRET` is written again from the environment. That write unlinks no account and keeps `enabled`, `required`, and the domain verification.
- **Different values.** It updates the provider. A new issuer or a new domain unlinks the linked SSO accounts, the same as an edit on the SSO card. Members link again at their next SSO sign-in.
- **Domain.** The operator sets the domain, so the seed verifies it without a TXT record. It uses the same step as a DNS verification: every other claim on that exact domain loses its verification and reports `superseded`. When the seed verifies the domain, it also enables the provider. A verified provider that a person disabled stays disabled.
- **Options.** `HYDRAOS_BOOTSTRAP_SSO_EXACT_DOMAIN` sets the exact domain match of the provider, and `HYDRAOS_BOOTSTRAP_SSO_DEFAULT_ROLE` sets its default role. The seed reads the two variables only when the issuer is set. A set variable resets the stored value at each start. This write unlinks no account and keeps the domain verification. A role of the organization wins over a system role with the same slug. The environment cannot clear a default role: a person clears it on the SSO card.
- **Role mappings.** For each entry, it maps the claim value to the role with that slug in the organization. A role of the organization wins over a system role with the same slug. It skips an entry with a warning if no role has the slug or if the role is owner-capable. It creates no role: it writes a skipped entry at the first later start after a person makes a role with that slug. It removes no mapping.

The seed never sets `required` to true and never deletes a provider. It has no option for [strict mode](#strict-mode): it leaves `strict`, `breakGlassUserId` and `demoteOnMissingClaim` as they are, and a new domain turns `strict` off as it does for each save. If you remove the variables later, the provider stays. An unset `HYDRAOS_BOOTSTRAP_SSO_ROLES_CLAIM` keeps the stored claim name. If discovery fails, the seed writes nothing.

The seed logs one line with the result (`created`, `updated`, or `unchanged`), the issuer, the domain, and the mappings it wrote or skipped. If an option variable is set, the line also has the exact domain value and the slug of the default role. The line has no secret.

### Role mappings without an issuer

Use this mode when another system owns the provider of the operator organization, for example Terraform through the API. Set `HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS` and `HYDRAOS_OPERATOR_ORG_ID`, and leave the issuer unset. The seed then reads no other `HYDRAOS_BOOTSTRAP_SSO_*` value. It never creates or changes the provider, so the other system stays the one owner of the issuer, the client, the domain, the roles claim, `enabled`, and `required`.

An install that cleared only the issuer and left the role mappings set is in this mode: the next start writes those mappings if the provider of the operator organization exists. Clear `HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS` too to turn the seed off.

On each start the seed does this:

- **The provider exists.** It applies the role mappings rule above: a write for each entry that is new or that points at another role, a skip with a warning for an unknown slug or an owner-capable role, and no delete. It logs one line with the mappings it wrote or skipped. For each written mapping the line also gives the role id and whether the role is a system role or an organization role, because a role of the organization wins over a system role with the same slug.
- **The provider does not exist.** It writes nothing and logs one warning. A mapping row needs its provider row.

The hub also writes the mappings in the request that creates the provider of the operator organization (`upsertProvider` in `organization-sso.service.ts`, on the create path only), so no restart is necessary after that create. The request calls `writeOperatorSsoRoleMappings`, the function that the seed calls: the same rule, the same skips, the same log line, and no delete. The module gives the service the mappings through the `OPERATOR_SSO_SEEDED_ROLE_MAPPINGS` provider, which reads the environment one time. The request writes nothing for another organization, on an update, with an issuer in the environment, or with no role mappings in the environment. The line that records the create carries `seededRoleMappings=[...]` with the written claim values and the actor.

The create and the mapping writes are not one transaction: a session create goes through the auth library, and the provider writer takes no transaction. If a mapping write fails, the request removes the new provider row with `repository.delete`, the call that `register` uses to roll back a session create, and the mapping rows go with the provider. The request then fails with an `InternalServerErrorException` whose message names the class of the cause and says to create the provider again. It logs the cause one time, with the stack. If the removal fails too, the request logs a second error line, which says that the provider exists with mappings that are not complete, and the next start writes them. A person who signs in through SSO for the first time while the provider has no mapping gets the default role, Member.

In each mode, a mapping write that fails after other writes first logs one warning with the mappings that the seed wrote (`... not all written: mappingsWritten=[...] mappingRoles=[...]`), so a log line always names a mapping that exists.

The mode exists because of the grant rule on the API (section "Role sync (IdP role-claim mapping)"). An API key cannot write a role mapping, because the routes need a session. The seed has no request actor: the environment of the hub is the statement of the operator, and the seed maps each role that is not owner-capable. The create request gets nothing more than the next start gives, because the claim values and the roles come from the environment and never from the request.

If two replicas start at the same time and write the same mapping, one write wins and the other replica leaves that row.

### Where the seed runs

The seed runs only where the environment of the hub carries the `HYDRAOS_BOOTSTRAP_SSO_*` values. A deployment that manages the SSO provider of the operator organization in another way, for example with Terraform, leaves the issuer unset. It can still set `HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS`, and the seed then writes the role mappings only.

The page for a self-hosted install is [`apps/docs/content/self-host/configuration-reference.mdx`](../apps/docs/content/self-host/configuration-reference.mdx), section "SSO Bootstrap". It carries the same table and a Zitadel example. Change both when the variables change. The API path that Terraform uses is in [`apps/docs/content/organizations/single-sign-on.mdx`](../apps/docs/content/organizations/single-sign-on.mdx), section "Configure SSO through the API".

One provider row has one owner: the boot seed or another tool. If a deployment sets the issuer and also manages the row with another tool, the seed resets the row to the values of the environment at each start.

### Strict mode for the operator organization

The seed cannot turn strict mode on (section "Strict mode"). `ProviderKeyOutsideSeedOptions` in `apps/api/src/organizations/sso/sso-provider-seed.ts` keeps `strict`, `breakGlassUserId` and `demoteOnMissingClaim` out of the seed options, for two reasons:

- Strict mode needs `required`, and the seed never sets `required` to true.
- Strict mode needs a break-glass account, and `breakGlassUserId` is the id of a user row. The database makes that id when the hub creates the user: at the first start for the account of the operator bootstrap, and later for each other person, for example at the first SSO sign-in. The environment thus has no value for it before the hub runs.

An Owner turns strict mode on through the API after the hub is up:

1. Make sure that the provider is enabled, that its domain is verified, and that `required` is on. The seed verifies the domain and then enables the provider. `required` comes from `PUT /organizations/sso-provider`.
2. Choose the break-glass account: an Owner of the operator organization with a password and no active ban. On an install where the operator bootstrap runs (`apps/api/src/common/bootstrap/operator-bootstrap.ts`), the Owner account that it creates for `HYDRAOS_OPERATOR_EMAIL` is such an account after the first start. On an install whose operator policy denies designation, that bootstrap creates the organization and does not create the Owner, so name an Owner that has a password.
3. Sign in as an Owner of the operator organization and send `PUT /organizations/sso-provider` with the issuer, the domain and the client id of the provider, `strict: true`, and the user id of the account as `breakGlassUserId`.

The caller of step 3 must be an Owner. An API key whose scope does not hold each permission of the Owner role gets `403`, so a tool that turns `enabled` and `required` on with such a key cannot turn strict mode on.

A later start of the hub keeps `strict`, `breakGlassUserId` and `demoteOnMissingClaim`. A new domain in the environment turns `strict` off, as each change of the domain does.

## Local development

`task up` starts a Dex IdP on `:5556` (issuer `http://127.0.0.1:5556/dex`; port declared in `devenv/modules/ports.nix`). The hub bootstrap seed (`apps/api/src/common/bootstrap/seed-sso-provider.ts`) registers SSO providers, already domain-verified, for two seeded organizations: `sso.hydraos.local` (SSO enabled) and `sso-required.hydraos.local` (SSO required). The seed writes through the same provider writer as the REST API, so the client secret is stored encrypted. The endpoints come from the seed and not from a discovery request, so the hub starts while Dex is down. Only this seed can store an `http://` issuer, and it runs only in simulation posture. A change of `LOCAL_SSO_ISSUER` unlinks the Dex accounts of the two providers, and each member links again at the next SSO sign-in. Dex test users, all with password `hydraos`:

- `sso-member@sso.hydraos.local` — existing member, plain SSO sign-in
- `sso-invitee@sso.hydraos.local` — pending invitation, exercises JIT provisioning
- `sso-required-member@sso-required.hydraos.local` — member of the SSO-required organization
- `hydraos@hydraos.local` — Owner of the default tenant, for SSO on the staff hostname
- `hydraos-2@hydraos.local` — Admin in the default tenant, for SSO on the staff hostname
- `hydraos-1@hydraos.local` — Member in the default tenant, for SSO on the staff hostname

The local Dex client also registers the staff-host callback (`http://staff.localhost:<hub web port>/api/v1/auth/sso/callback`, from `P.urls.staffWeb` in `devenv/modules/ports.nix`), in addition to the localhost hub API and web callbacks written in `devenv.nix`.

`task up` seeds no SSO provider for the operator organization, because `devenv` sets no `HYDRAOS_BOOTSTRAP_SSO_*`. To sign in on the staff hostname through Dex, set them for the hub in `stack.local.nix` (`stackOverrides.hub`): `HYDRAOS_BOOTSTRAP_SSO_ISSUER` to `http://127.0.0.1:<dex port>/dex` (the Dex port of the slot), `HYDRAOS_BOOTSTRAP_SSO_CLIENT_ID=brokkr-local`, `HYDRAOS_BOOTSTRAP_SSO_CLIENT_SECRET=brokkr-local-secret` and `HYDRAOS_BOOTSTRAP_SSO_DOMAIN=hydraos.local`, then run the managed edition. `seedOperatorSsoProvider` (`apps/api/src/common/bootstrap/seed-operator-sso.ts`) then writes the provider of the operator organization at boot. Like `seed-sso-provider.ts`, it accepts the `http://` Dex issuer only in simulation posture (`resolveAuthBypassPolicy().seedBypassUser`) and rejects it everywhere else with `OIDC issuer must use HTTPS`.

## Self-hosting

The callback URL registered at the IdP must use the hub's public origin — set `BASE_URL` (and `BETTER_AUTH_TRUSTED_ORIGINS` for additional origins). See [`deploy/README.md`](../deploy/README.md).

The hub trusts the origins of `BASE_URL`, `WEB_BASE_URL` and `BETTER_AUTH_TRUSTED_ORIGINS`. It trusts `http://localhost:5173` and `http://localhost:3000` only when none of the three is set. A hub that has a public `BASE_URL` and is also opened at localhost names the localhost origin in `BETTER_AUTH_TRUSTED_ORIGINS`.

Customer-facing setup guide: [`apps/docs/content/organizations/single-sign-on.mdx`](../apps/docs/content/organizations/single-sign-on.mdx).
