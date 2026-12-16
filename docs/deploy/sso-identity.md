# SSO & OIDC Authentication Guide

This guide describes how to configure, authenticate, and secure remote client connections, workspaces, and API endpoints using the built-in authentication engine of `@nogoo9/no-crd`.

---

## 🔒 Setting Up the OIDC Identity Provider

You can integrate any standard OpenID Connect (OIDC) Identity Provider (IdP) like **Keycloak**, **Okta**, or **Auth0**. Below are configurations for each.

### 1. Keycloak Setup (Local Development)
To run and test the authorization setup locally:
```bash
docker run -p 127.0.0.1:8080:8080 \
  -e KC_BOOTSTRAP_ADMIN_USERNAME=admin \
  -e KC_BOOTSTRAP_ADMIN_PASSWORD=admin \
  quay.io/keycloak/keycloak start-dev
```
1. Access the console at `http://localhost:8080` and sign in.
2. Select your realm (e.g., `master` or create `nogoo9`).
3. Under **Client Scopes**, create a scope named `mcp:tools`. Inside this scope's **Mappers**, add an **Audience** mapper:
   - **Name**: `audience-config`
   - **Included Custom Audience**: The MCP Server base URL (e.g., `http://localhost:3000`). This populates the `aud` claim in the issued JWT.
4. Under **Clients**, create `mcp-server`:
   - **Client authentication**: Enabled (confidential client).
   - **Service accounts roles**: Enabled.
   - In the client's **Credentials** tab, retrieve the **Client Secret**.

### 2. Okta Configuration
1. In the Okta Admin Console, go to **Applications** > **Applications** > **Create App Integration**.
2. Select **OIDC - OpenID Connect** and **Web Application**.
3. Add a Client Secret and enable Authorization Code and Refresh Token grants.
4. Set the **Sign-in redirect URI** to your dashboard endpoint (e.g. `http://localhost:3000/` or `https://nogoo9.company.com/`).
5. Ensure Okta's Authorization Server is configured to issue an audience claim matching your server's URI, and map roles (such as AD groups) into a custom claim.

### 3. Auth0 Configuration
1. Navigate to **Applications** > **Create Application** and choose **Regular Web Applications**.
2. Go to **Settings** and copy the Client ID and Client Secret.
3. In **Allowed Callback URLs**, add your dashboard's URL.
4. In **APIs**, register your MCP server's URL as an API audience. This instructs Auth0 to return access tokens in JWT format containing the correct `aud` and `scope` claims rather than opaque tokens.

---

## 🔑 JWT Signature Verification Modes

Enable authentication check on the server by setting `AUTH_ENABLED="true"`. The server verifies tokens using one of the following modes, mapped from environment variables.

### 1. Signature Offloaded Mode
If signature verification is handled by an upstream Ingress Controller, API Gateway (e.g. Traefik, Kong), or OAuth Proxy, you can disable signature check:
```bash
JWT_VERIFICATION_REQUIRED="false"
```
*When set to `false`, the server will skip cryptographic checks and only decode claims. Use this only if the upstream network is secure and guarantees token verification.*

### 2. Symmetric HMAC-SHA256 (`HS256`)
If the server shares a common secret with the token issuer:
```bash
JWT_SECRET="your-symmetric-hmac-shared-key-must-be-long-and-secure"
```

### 3. Asymmetric SPKI Public Key (`RS256` / `ES256`)
If tokens are signed with a private key and you have the public key in PEM format:
```bash
JWT_PUBLIC_KEY="-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA...\n-----END PUBLIC KEY-----"
```

### 4. JSON Web Key Sets (`JWKS_URI`)
For modern identity providers that publish public keys:
```bash
JWKS_URI="http://keycloak.security:8080/auth/realms/nogoo9/protocol/openid-connect/certs"
AUTH_ISSUER="http://keycloak.security:8080/auth/realms/nogoo9"
```
*The server fetches keys from this URI and caches them in memory for 5 minutes to reduce network roundtrips.*

### 5. OAuth 2.0 Token Introspection (`INTROSPECTION_ENDPOINT`)
For opaque tokens or checking live session status in real-time (RFC 7662):
```bash
INTROSPECTION_ENDPOINT="http://keycloak.security:8080/auth/realms/nogoo9/protocol/openid-connect/token/introspect"
OAUTH_CLIENT_ID="mcp-server"
OAUTH_CLIENT_SECRET="your-client-secret"
```

---

## 🎯 Audience Claim Verification
To prevent token replay attacks, the server validates the `aud` claim:
- **Expected Audience Resolution**: Set via `JWT_AUDIENCE` in the environment (falling back to `OAUTH_CLIENT_ID`, or resolved dynamically from the verified request protocol and host headers when `TRUST_PROXY` allows).
- **Prefix Matching**: In alignment with RFC 8707 / MCP resource indicator rules (`checkResourceAllowed()` in `src/k8s/auth.ts`), the **configured/expected audience path must be a path-boundary prefix of the token's `aud` claim**. For example, a token signed for `http://localhost:3000/mcp` satisfies an expected audience of `http://localhost:3000/`.

---

## 🏷️ Role and Scope Mapping & Access Hierarchy

Access control checks are evaluated against both the client application's capabilities (OAuth scopes) and the user's role assignments (User roles):

| Environment Variable | Default Value | Description / Purpose |
| :--- | :--- | :--- |
| `AUTH_REQUIRED_READ_SCOPE` | `"nogoo9:read"` | Scope required for read/view operations (e.g. listing pods/workspaces). |
| `AUTH_REQUIRED_WRITE_SCOPE` | `"nogoo9:write"` | Scope required for write/mutation operations (e.g. creating/deleting pods). |
| `AUTH_REQUIRED_ADMIN_SCOPE` | `"nogoo9:admin"` | Scope required for administrative tools (e.g. spawning workspaces on behalf of others). |
| `AUTH_REQUIRED_READ_ROLE` | `"viewer"` | Role required for read/view operations. |
| `AUTH_REQUIRED_WRITE_ROLE` | `"user"` | Role required for write/mutation operations. |
| `AUTH_ADMIN_ROLE` | `"admin"` | Role required for administrator access. |
| `AUTH_DEFAULT_ROLE` | `"viewer"` | Fallback role applied if the token contains no roles (`userRoles.length === 0`). |

### Access Control Rules & Bypasses
* **Admin Hardening**: Administrative operations require BOTH the admin role (`AUTH_ADMIN_ROLE`) and the admin scope (`AUTH_REQUIRED_ADMIN_SCOPE`), or membership in the explicit `AUTH_ADMIN_USERS` allowlist.
* **Scope Hierarchy**: Admin scope (`nogoo9:admin`) satisfies read and write checks, and write scope (`nogoo9:write`) satisfies read checks (except `scope:<x>` API visibility, which checks exact scope matches).
* **Fail-Closed Scope Enforcement**: Whenever a required scope (`AUTH_REQUIRED_READ_SCOPE`, `AUTH_REQUIRED_WRITE_SCOPE`, or `AUTH_REQUIRED_ADMIN_SCOPE`) is non-empty, tokens missing `scope`/`scp` claims fail closed with `403 Forbidden`. Scope validation is bypassed only when the corresponding `AUTH_REQUIRED_*_SCOPE` variable is explicitly set to `""` (or the caller is in `AUTH_ADMIN_USERS`).
* **Claim Extraction Customization**: Extract user identity from custom claims using `AUTH_SUB_JSONPATH` (defaults to `$.sub`). Extract roles using `AUTH_ROLES_JSONPATH` (`$.realm_access.roles`) and scopes using `AUTH_SCOPE_JSONPATH` (`$.scope`). Custom JSONPaths do not fall back silently to `$.roles`/`$.scp`.

---

## 🔌 RFC 9728 Compliance & OAuth Discovery

To allow remote clients or agents to authenticate dynamically, the server hosts standard OAuth Protected Resource Metadata:

### Metadata Discovery Endpoint
The server hosts a standardized JSON discovery document at `GET /.well-known/oauth-protected-resource` returning:
- Supported authorization servers.
- Token format specifications.
- Required scopes.

### Unauthorized Challenges
If a client attempts to access a protected endpoint or execute a tool without a valid JWT token when `AUTH_ENABLED` is true, the server returns a `401 Unauthorized` response with the following headers:
- `WWW-Authenticate`: Points the client to the metadata endpoint using the `resource_metadata` parameter.
- `Link`: A rel-link pointing to the metadata location.

Example response headers:
```http
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource"
Link: <http://localhost:3000/.well-known/oauth-protected-resource>; rel="oauth-protected-resource"
```

---

## 🌐 Workspace Proxy Routing & Cookie Bootstrapping

The reverse routing proxy handles browser authentication using a token-to-cookie bootstrap mechanism:

### 1. Token Bootstrapping on First Access
Standard browser links (`<a>` tags) and `<iframe>` sources do not support setting custom `Authorization` HTTP headers. When opening a workspace, the dashboard appends the active JWT token to the URL:
```
http://localhost:3000/route/ws-1/?token=<JWT>
```
The reverse proxy validates this token, allows access to the pod, and immediately issues a path-scoped, secure session cookie:
```http
Set-Cookie: nocr_token=<JWT>; Path=/route/ws-1/; SameSite=Lax; HttpOnly; Max-Age=<ttl>
```
The `Max-Age` is derived from `min(remainingSecondsFromExp, PROXY_TOKEN_COOKIE_TTL)` (default ceiling: `86400` seconds / 24 hours; see Issue `#33`), falling back to `PROXY_TOKEN_COOKIE_TTL` only when `exp` is absent and clearing expired tokens immediately when `remaining <= 0`. Subsequent requests (loading JS, CSS, images, or opening WebSockets) automatically transmit the cookie.

### 2. Direct URL Access & SSO Redirect
If a user navigates directly to a workspace URL (e.g. `http://localhost:3000/route/ws-1/`) and has no active cookies:
1. The proxy challenges the request. Since it is a direct browser page request (`Accept: text/html`), it redirects the user to the main dashboard:
   ```http
   Location: /?redirect_uri=/route/ws-1/
   ```
2. The dashboard prompts them to sign in.
3. Once logged in, the dashboard reads the `redirect_uri` and automatically routes the user back to the workspace URL with a fresh bootstrap token:
   `/route/ws-1/?token=<new-token>`

### 3. Session Cookies Resilience
To keep sessions resilient and survive short access token lifetimes:
- A stateless signed cookie (`nocr_sess`, carrying `sub`, `roles`, and `scopes`) is minted on first successful JWT verification.
- **BFF Token Refresh**: If the OIDC Identity Provider returns a `refresh_token` during OIDC PKCE login, the UI stores it via `POST /auth/set-refresh`, and the gateway encrypts it inside a `nocr_refresh` cookie (`HttpOnly`, `SameSite=Lax`, `Secure` controlled by `AUTH_COOKIE_SECURE`). When performing backchannel token refreshes inside Kubernetes, `OAUTH_SERVER_TOKEN_URL` takes precedence over `OAUTH_TOKEN_URL`.
- **Upper-Bound Dynamic Cookie TTLs (Issue #33)**: Each cookie's `Max-Age` is capped by its configured limit — `nocr_token` uses `min(jwtExpRemaining, PROXY_TOKEN_COOKIE_TTL)` and `nocr_refresh` uses `min(refresh_expires_in, PROXY_REFRESH_COOKIE_TTL)` (positive finite values only; invalid or `0` claims fall back cleanly to the configured TTL without `NaN` propagation). See [Cookie TTL Alignment](./architecture.md#cookie-ttl-alignment).
- **Proxy Trust & Cookie `Secure` Attribute**: Set `TRUST_PROXY=true` (or CIDR/hop count; default `false`) when terminating TLS at a reverse proxy/Ingress so `AUTH_COOKIE_SECURE=auto` accurately detects `X-Forwarded-Proto: https` (or set `AUTH_COOKIE_SECURE=true` explicitly).
- **Internal Peer Port Isolation**: Multi-replica zero-`secrets`-RBAC peer key discovery binds `/internal/session-key` on `INTERNAL_PORT` (`3001`, pod-internal only) rather than the public traffic port (`PORT`).
- **CSRF-Safe Logout**: `/logout` and `/mcp/logout` require `POST` (`GET` returns `405 Method Not Allowed` with `Allow: POST`) and scope workspace cookie clearing strictly to authenticated caller pods.
- **Stale Cookie Cleanup**: Only when the IdP definitively rejects a refresh token (HTTP `400`/`401`, `invalid_grant`, or `invalid_token`) does the gateway immediately clear `nocr_refresh`; transient `5xx`/network outages preserve the cookie so temporary IdP hiccups do not terminate user sessions.
- **Refresh Token Rotation Safety**: The gateway supports strict refresh token rotation via a singleflight deduplication pattern (keyed by SHA-256 hash with a 5-second post-settlement grace cache) — concurrent requests for the same token coalesce into one IdP round-trip cleanly. See [Refresh Token Rotation & Singleflight](./architecture.md#refresh-token-rotation-singleflight-deduplication) in the Architecture Guide.
- **Proactive Expiry Warning**: When auto-relogin is disabled (`!isAutoRefresh`), the dashboard checks expiry every 10s and displays a warning banner within **5 minutes (300 seconds)** of expiration with a `"Re-Authenticate"` button that initiates a standard PKCE redirect.

#### Cookie TTL & Security Configuration

| Environment Variable | Default | Description |
|---|---|---|
| `PROXY_SESSION_TTL` | `1800` (30 min) | Max-Age for the `nocr_sess` session cookie |
| `PROXY_REFRESH_COOKIE_TTL` | `604800` (7 days) | Upper-bound cap (`min(refresh_expires_in, PROXY_REFRESH_COOKIE_TTL)`) for `nocr_refresh` |
| `PROXY_TOKEN_COOKIE_TTL` | `86400` (24 hours) | Upper-bound cap (`min(jwtExpRemaining, PROXY_TOKEN_COOKIE_TTL)`) for `nocr_token` |
| `AUTH_COOKIE_SECURE` | `auto` | Sets cookie `Secure` flag (`auto` inspects request TLS / trusted `X-Forwarded-Proto`, or explicit `true`/`false`) |
| `TRUST_PROXY` | `false` | Fastify `trustProxy` setting (`false`, `true`, hop count, or CIDR/IP list) for forwarded proto/IP headers |
| `OAUTH_SERVER_TOKEN_URL` | - | Internal/cluster token endpoint used by the gateway BFF (takes precedence over browser `OAUTH_TOKEN_URL`) |
| `INTERNAL_PORT` | `3001` | Dedicated pod-internal port serving `/internal/session-key` when `env`/K8s `Secret` key resolution is inactive |

---

## 🖥️ Workspace Application Authentication Integration

Workspace applications (such as custom React single-page apps or web IDE tools running inside the pods) can choose from **four authorization modes** defined in their template annotations. These modes control how the gateway delivers identity information to your container.

### Auth Mode Annotation

Set the annotation on your template ConfigMap:

```yaml
annotations:
  nogoo9/workspace-auth-mode: "inject-headers,token-api"  # Comma-separated list
```

### 1. `inject-headers` (Default when `AUTH_ENABLED=true`)

The gateway validates the user's cookies/token, then **rewrites request headers** before forwarding to your container. Your application reads identity from standard HTTP headers — no OIDC integration needed in your app.

**Injected Headers:**

| Header | Value | Always Present |
|---|---|---|
| `x-user-sub` | User's K8s-label-safe OIDC subject claim (e.g. `alice-smith`) | Yes (when `!no-auth` and authenticated) |
| `x-forwarded-user` | Same verified K8s-label-safe subject claim | Yes (when `!no-auth` and authenticated) |
| `x-user-roles` | Comma-separated roles (e.g. `user,admin`) | If roles claim exists |
| `x-forwarded-email` | Caller `email` claim | If present on JWT payload |
| `authorization` | `Bearer <JWT access token>` (caller `authorization` scrubbed on session-only requests) | If raw token is available |
| `x-workspace-jwt` | Raw JWT access token (same as Bearer) | If `AUTH_INJECT_WORKSPACE_JWT=true` and raw token available |

> [!NOTE]
> Inbound `x-user-sub`, `x-forwarded-user`, `x-user-roles`, `x-forwarded-email`, `x-workspace-jwt`, `authorization`, and gateway `nocr_*` cookies are unconditionally scrubbed before upstream forwarding (`buildSanitizedUpstreamHeaders`) to prevent header spoofing and session-cookie leakage.

> [!IMPORTANT]
> The extracted subject from `AUTH_SUB_JSONPATH` (default `$.sub`) MUST satisfy Kubernetes label value constraints (`1–63` characters matching `^[A-Za-z0-9]([A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$`, no `@` or `|`). Requests carrying non-conforming subjects fail closed with HTTP `403 Forbidden` (`InvalidUserIdentityError`). If your OIDC provider places email addresses in `sub`, configure `AUTH_SUB_JSONPATH` to point to a label-safe claim (such as `$.preferred_username` or `$.custom_user_id`).

**Example: Node.js/Express reading injected headers**

```javascript
app.get('/api/whoami', (req, res) => {
  const userSub = req.headers['x-user-sub'] || 'anonymous';
  const roles = (req.headers['x-user-roles'] || '').split(',');
  const isAdmin = roles.includes('admin');

  res.json({ user: userSub, roles, isAdmin });
});
```

No client-side JavaScript is needed — the browser sends cookies automatically, and the gateway handles authentication before the request reaches your container.

### 2. `token-api` — Client-Side Token Retrieval

Exposes local endpoints that your workspace SPA can query to obtain the authenticated user's credentials. Use this when your frontend needs to make authenticated API calls to external services.

#### `GET /route/<workspace-id>/_auth/token`

Returns the current session and (if available) raw JWT token:

```javascript
// In your workspace SPA (relative to /route/<workspace-id>/)
const resp = await fetch('./_auth/token', { credentials: 'include' });
const data = await resp.json();

// Response format:
// {
//   "token": "eyJhbGciOiJSUzI1NiIs...",  // Raw JWT (or null if only session cookie)
//   "session": {
//     "sub": "alice-smith",
//     "roles": ["user", "admin"],
//     "scopes": ["openid", "mcp:read"],
//     "iat": 1718234567,
//     "exp": 1718236367
//   }
// }

// Use the token for external API calls
const apiResp = await fetch('https://api.company.com/data', {
  headers: { 'Authorization': `Bearer ${data.token}` }
});
```

> [!NOTE]
> The `_auth/*` routes live under your workspace route prefix (`/route/<workspace-id>/_auth/*`), so relative paths like `./_auth/token` resolve cleanly both with and without `BASE_URL`, and are intercepted by the gateway before reaching your container. Also note `_auth/token` and `_auth/authorize` strictly enforce `private` owner-only visibility regardless of `nogoo9/api.*` annotations.

#### `GET /route/<workspace-id>/_auth/authorize`

Redirect-based OIDC flow for workspace SPAs. Redirects the browser to the workspace route with the token appended:

```javascript
// Redirect the user to get a fresh token
const callbackUrl = encodeURIComponent(window.location.href);
window.location.href = `./_auth/authorize?redirect_uri=${callbackUrl}&response_mode=fragment`;

// After redirect, your SPA reads the token from the URL fragment:
// https://gateway/route/ws-1/app#token=eyJhbGci...
const hash = new URLSearchParams(window.location.hash.substring(1));
const token = hash.get('token');
```

**Parameters:**

| Parameter | Required | Description |
|---|---|---|
| `redirect_uri` | **Yes** | Same-origin URL strictly under `${basePrefix}/route/<workspace-id>` (blocks control chars, backslashes, and open redirects) |
| `response_mode` | No | `fragment` (default) appends `#token=...`, `query` appends `?token=...` |

#### `POST /route/<workspace-id>/_auth/refresh`

Silently refreshes an expired access token using the encrypted refresh cookie (`nocr_refresh`). This enables long-running workspace sessions without user interaction:

```javascript
// When the token expires, call refresh
async function refreshToken() {
  const resp = await fetch('./_auth/refresh', {
    method: 'POST',
    credentials: 'include'  // Sends the nocr_refresh HttpOnly cookie
  });

  if (resp.ok) {
    const { token } = await resp.json();
    // The gateway also updates nocr_sess and nocr_refresh cookies automatically
    return token;
  }

  // If refresh fails (e.g. refresh token expired), redirect to login
  window.location.href = './_auth/authorize?redirect_uri=' +
    encodeURIComponent(window.location.href);
}
```

**How the refresh flow works:**
1. Your SPA calls `POST ./_auth/refresh` with cookies
2. The gateway authorizes workspace ownership/visibility **before** decrypting `nocr_refresh` via AES-256-GCM
3. It exchanges the refresh token with the Identity Provider for a new access token (concurrent requests are coalesced via singleflight)
4. It verifies the refreshed user still owns/can access the workspace pod (`403` still preserves rotated cookies to avoid burning single-use refresh tokens)
5. It updates all three cookies (`nocr_sess`, `nocr_refresh`, `nocr_token`) with dynamically computed TTLs and returns the new token
6. On definitive invalidation (`400`/`401`/`invalid_grant`), `nocr_refresh` is cleared and `401` is returned; on transient IdP outages, `nocr_refresh` is preserved and `503` is returned

### 3. `no-auth` — Public Workspaces

Bypasses all authentication and ownership checks. Traffic is forwarded directly to the container without any auth validation.

```yaml
annotations:
  nogoo9/workspace-auth-mode: "no-auth"
```

**Behavior:**
- No `x-user-sub` or `authorization` headers are injected
- No ownership verification — any user (or anonymous request) can access the workspace
- `_auth/token`, `_auth/authorize`, and `_auth/refresh` return `403` unless `token-api` is also included in `nogoo9/workspace-auth-mode`

> [!WARNING]
> Only use `no-auth` for genuinely public workspaces (e.g. demo environments, documentation sites). Any data in the workspace container is accessible to anyone who knows the workspace URL.

### 4. Combining Modes

Modes are comma-separated and can be combined:

```yaml
# Enable both header injection AND token API endpoints
nogoo9/workspace-auth-mode: "inject-headers,token-api"
```

This is the most common configuration for SPAs that need both:
- Server-side identity via headers (for backend API calls from the container)
- Client-side token retrieval (for the SPA frontend to call external services)

### 5. Requiring Raw Tokens (`nogoo9/auth-require-token`)

Some workspace applications require a raw OIDC access token (not just session cookie authentication). Set this annotation to force re-authentication:

```yaml
annotations:
  nogoo9/workspace-auth-mode: "token-api"
  nogoo9/auth-require-token: "true"
```

When `auth-require-token` is `true`:
- If the request only carries a `nocr_sess` session cookie (without a raw JWT), the proxy first attempts a backchannel refresh using `nocr_refresh` (`OAUTH_SERVER_TOKEN_URL`) and emits updated cookies plus `x-refreshed-token` if it succeeds.
- Only if no raw token can be obtained does the proxy reject WebSocket/API callers with `401 Unauthorized` (or redirect browser `Accept: text/html` requests to the dashboard login page).
- This ensures the workspace always receives a fresh, verifiable token when required.

---

## 🛠️ Testing Script: Generating Test Tokens

Below is a simple Node.js / Bun script to generate and sign test tokens for each algorithm using the `jose` library (install via `bun add jose`).

```javascript
import * as jose from 'jose';

const issuer = 'https://auth.company.com/oauth';
const audience = 'mcp-server';

// 1. Generate HS256 Token
async function generateHS256(secretText) {
  const secret = new TextEncoder().encode(secretText);
  return await new jose.SignJWT({ sub: 'test-user-hmac' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setIssuer(issuer)
    .setAudience(audience)
    .setExpirationTime('2h')
    .sign(secret);
}

// 2. Generate RS256 Token
async function generateRS256() {
  // Generate a mock keypair
  const { publicKey, privateKey } = await jose.generateKeyPair('RS256');
  
  // Export public key in PEM format to set as JWT_PUBLIC_KEY
  const spkiPem = await jose.exportSPKI(publicKey);
  console.log("Set this as JWT_PUBLIC_KEY:\n", spkiPem);

  const token = await new jose.SignJWT({ sub: 'test-user-rsa' })
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuedAt()
    .setIssuer(issuer)
    .setAudience(audience)
    .setExpirationTime('2h')
    .sign(privateKey);
    
  return token;
}

// Run generation
const hmacToken = await generateHS256('your-symmetric-hmac-shared-key-must-be-long-and-secure');
console.log("HS256 Token:\n", hmacToken);

const rsaToken = await generateRS256();
console.log("RS256 Token:\n", rsaToken);
```
