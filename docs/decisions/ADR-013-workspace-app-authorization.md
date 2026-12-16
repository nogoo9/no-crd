# ADR-013: Workspace App Authorization Support

## Status

Accepted

## Date

2026-06-02

## Context

<!-- 
16:9 dark-mode software architecture diagram titled "Workspace App Authorization in Kubernetes Cluster" illustrating:
1. User Browser / Client sending HTTPS/WS requests with cookies (nocr_sess, nocr_token, nocr_refresh) to no-crd Gateway (Stateless BFF Proxy) inside Kubernetes Cluster.
2. Gateway setting path-scoped HttpOnly cookies back to User Browser / Client.
3. Singleflight OIDC Refresh (SHA-256 Coalescing) exchanging nocr_refresh with OIDC Identity Provider (Keycloak) for new JWT + rotated cookie (no server-side session store).
4. Header & Cookie Scrubbing (strips spoofed headers & nocr_*) forwarding X-User-Sub, X-Forwarded-User, X-User-Roles, and Authorization to Workspace App Pod / Container (HTTP & WebSocket Backend).
5. Frontend SPA (Browser Tab) calling path-scoped Token API (GET ./_auth/token, POST ./_auth/refresh, /authorize).
-->
![Workspace Auth Architecture](/workspace_auth_architecture.png)

The `@nogoo9/no-crd` gateway routes HTTP and WebSocket traffic to dynamically spawned workspace pods under the path `/route/:workspaceId/*`. When authentication is enabled (`AUTH_ENABLED=true`), the gateway intercepts requests and validates the user's session using cookies (`nocr_token` and `nocr_sess`).

Applications running inside these workspaces (both client-side frontends and containerized backends) frequently need the user's authenticated JSON Web Token (JWT) to call external APIs, databases, or other services.

However:
1. **Cookie Scoping & Security**: The `nocr_token` cookie containing the JWT is marked `HttpOnly` for XSS protection. Frontend JavaScript running inside the workspace cannot read it.
2. **Diverse Application Architectures**: Workspaces run a variety of applications:
   - Backend servers (Node.js, Python, Go) that make server-to-server calls.
   - Frontend Single-Page Apps (SPAs) running in the browser tab.
3. **Principle of Least Privilege**: Injecting credentials indiscriminately into every spawned workspace poses a security risk. The system must restrict credential exposure to workspaces that explicitly declare a requirement for them.
4. **Short-Lived Access Tokens**: OIDC providers issue short-lived access tokens (e.g. Keycloak's 5-minute default). When these expire mid-session, the user experiences disruptive page redirects or broken API calls. The gateway must handle token renewal transparently without interrupting the user's workflow.

We need a secure, standardized, and highly compatible mechanism to deliver the user's token and profile to workspace applications — and to keep those tokens fresh without user disruption.

## Decision

Implement three complementary, opt-in authentication delivery mechanisms, governed by a new pod template annotation `nogoo9/workspace-auth-mode`. Additionally, implement **proxy-level transparent token refresh** to silently renew expired tokens.

### 1. The Auth Mode Annotation (`nogoo9/workspace-auth-mode`)
The gateway inspects the target workspace pod's `nogoo9/workspace-auth-mode` annotation (comma-separated list of modes):

*   `inject-headers`: Explicitly enables backend header injection even when `AUTH_ENABLED=false`. When `AUTH_ENABLED=true`, identity and credential header injection is enabled **by default** for authenticated workspaces unless `no-auth` is present (with `x-workspace-jwt` additionally gated by `AUTH_INJECT_WORKSPACE_JWT`, which defaults to `true`).
*   `token-api`: Enables path-scoped token, authorize redirect, and refresh endpoints (`/_auth/token`, `/_auth/authorize`, `/_auth/refresh`).
*   `no-auth`: Marks the workspace as public/unauthenticated. Gateway auth/ownership checks are bypassed AND identity/credential header injection (`x-user-sub`, `x-forwarded-user`, `x-user-roles`, `x-forwarded-email`, `x-workspace-jwt`, `authorization`) is strictly disabled—failed or caller-supplied tokens are never forwarded.

```yaml
metadata:
  annotations:
    nogoo9/workspace-auth-mode: "inject-headers,token-api"
```

---

### 2. Delivery Mechanisms

#### A. Header Injection (Backend/Proxy)
When header injection is active (`AUTH_ENABLED=true` by default or `inject-headers` mode, and `no-auth` is **not** set), the HTTP and WebSocket proxies scrub spoofed client headers and inject the verified caller context into the forwarded request to the workspace container:

| Header | Description | Source |
|--------|-------------|--------|
| `x-user-sub` | The user's subject/identity ID | Extracted via `AUTH_SUB_JSONPATH` |
| `x-forwarded-user` | The user's subject/identity ID | Extracted via `AUTH_SUB_JSONPATH` |
| `x-user-roles` | Comma-separated list of user roles | Extracted via `AUTH_ROLES_JSONPATH` |
| `x-forwarded-email` | The user's email claim (if present) | `jwtPayload.email` |
| `x-workspace-jwt` | The raw JWT token value (gated by `AUTH_INJECT_WORKSPACE_JWT`, default `true`) | Request bearer/cookie token (omitted on session-only requests) |
| `authorization` | Standard Bearer token header | `Bearer <JWT>` (omitted on session-only requests; all incoming `Authorization` case variants scrubbed) |

On `no-auth` workspaces, none of these identity or credential headers are ever injected or forwarded.

*This enables server-side applications in the pod to instantly know the user context and use the JWT for outbound API calls.*

#### B. Token & Redirect APIs (Frontend SPA/Tab)
When `token-api` is active, the gateway exposes three endpoints relative to the workspace path (enforcing `private` owner-only visibility regardless of `nogoo9/api.*.visibility` annotations, except `no-auth` `/_auth/refresh`):
*   `GET /route/:workspaceId/_auth/token`: Returns `{"token": "<JWT>" | null, "session": { sub, roles, scopes, iat?, exp? } | null}`. Since it is path-scoped, the browser automatically attaches `nocr_token`/`nocr_sess`.
*   `GET /route/:workspaceId/_auth/authorize?redirect_uri=...`: Redirects the user's browser back to `redirect_uri` with the JWT in the hash fragment or query parameter (`response_mode=fragment|query`, returning `401` if no raw `token` is available).
    *   *Security*: Validates that `redirect_uri` is free of control characters/backslashes, same-origin with the gateway, and scoped strictly under `${basePrefix}/route/${workspaceId}`.
*   `POST /route/:workspaceId/_auth/refresh`: Authorizes workspace ownership/visibility **before** calling the OIDC `token_endpoint` using the encrypted `nocr_refresh` cookie. Returns `{"token": "<new JWT>", "expires_in": ...}` on success, `503` on transient IdP outages (preserving `nocr_refresh`), `401` only on definitive invalidation (clearing `nocr_refresh`), and preserves rotated `Set-Cookie` headers if post-refresh checks return `403`.

---

### 3. Proxy-Level Transparent Token Refresh

The core mechanism for handling short-lived access tokens. The gateway acts as a **Backend-for-Frontend (BFF) token mediator**, performing OIDC refresh token exchanges server-side — completely transparent to downstream workspace applications.

> [!NOTE]
> **Separation of Concerns**:
> - **Delivery Modes (1 & 2)**: When `AUTH_ENABLED=true`, identity and credential header injection (`1`) is enabled by default for authenticated workspaces unless `no-auth` is set (`AUTH_INJECT_WORKSPACE_JWT` controls `x-workspace-jwt`), while `token-api` (`2`) and unauthenticated `inject-headers` (`AUTH_ENABLED=false`) remain opt-in per-pod.
> - **Global Session Refresh (3)**: Transparent proxy-level refresh is a global gateway security feature. It is active for all requests to ensure user ownership checks and gateway session validation continue to function seamlessly after token expiration, regardless of whether the workspace has opted into credential delivery.
> - **Explicit Refresh Endpoint**: The `POST /_auth/refresh` endpoint is part of the `token-api` mode. It allows frontend SPAs to explicitly trigger a refresh and get the new token value directly in their JavaScript memory.

#### A. Encrypted Refresh Cookie (`nocr_refresh`)
On initial OIDC login, the dashboard UI sends the refresh token to the gateway via `POST /auth/set-refresh`. The gateway:
1. Encrypts the refresh token using **AES-256-GCM** with a key derived via **HMAC-SHA256** from the session secret (same key cascade as ADR-002) with domain separation label `"nocr_refresh_encryption"` to avoid key reuse with the HMAC-signed `nocr_sess`.
2. Stores it as an HttpOnly cookie scoped to `${basePrefix}/` (`/` when `BASE_URL` is unset): `nocr_refresh=<encrypted>; Path=${basePrefix}/; SameSite=Lax; HttpOnly; Max-Age=<clamped_ttl>`.

The refresh token **never touches `localStorage`** or any JavaScript-accessible storage.

#### B. Transparent Auth Hook Refresh
The gateway's global `preHandler` auth hook is extended with a refresh step. When a request arrives:

1. Extract raw token from `Authorization: Bearer`, `?token=`, or `nocr_token` cookie (in that precedence order)
2. If **no** raw token is present, try `nocr_sess` cookie → HMAC verify
3. Otherwise verify the extracted JWT; if expired/invalid, try encrypted `nocr_refresh` cookie → singleflight OIDC `token_endpoint` refresh → verify refreshed JWT & mint `nocr_sess`, `nocr_token`, and rotated `nocr_refresh` cookies
4. If `nocr_token` failed and refresh was not definitively rejected, fall back to valid `nocr_sess` (except on `nogoo9/auth-require-token="true"` workspaces, where `proxyPreHandler` runs a secondary refresh or rejects session-only requests with `401`)
5. Fail → return `401` (or redirect for browser document requests — see Section D)

By the time any downstream route handler (proxy, `_auth/token`, etc.) executes, `request.jwtPayload` and `request.token` are already populated with valid values. **Downstream applications require zero code changes.**

#### C. Refresh Token Rotation
Each successful refresh automatically rotates the refresh token: the new refresh token from the OIDC provider replaces the old `nocr_refresh` cookie. This follows the OAuth 2.0 Security Best Current Practice (RFC 9700) to limit the window of exposure for any single refresh token.

#### D. Graceful Degradation
The system degrades gracefully across multiple failure modes:

| Failure Mode | Behavior |
|---|---|
| **No refresh token** (OIDC provider doesn't issue one) | Falls back to `nocr_sess` session cookie (30-min sliding window from ADR-002) |
| **Refresh token expired/revoked** | For browser document requests (`GET` + `Accept: text/html`), redirects to `/?redirect_uri=<current_url>` for re-authentication. For API requests, returns `401`. |
| **OIDC provider unreachable** | Falls back to `nocr_sess` if still valid; otherwise returns `401` |
| **Refresh timeout** (> 5 seconds) | Aborts refresh, falls back to `nocr_sess` or `401` |

---

## Alternatives Considered

### 1. Storing Refresh Tokens in Cookies or LocalStorage (Client-Side)
- **Pros**: Allowed workspaces to directly request token refreshes.
- **Cons**: Severe security risk. Exposing long-lived refresh credentials to frontend storage makes them vulnerable to exfiltration via XSS.
- **Rejected**: Followed [ADR-005](/decisions/ADR-005-ui-proactive-oidc-refresh) which mandates no client-side refresh token storage. The encrypted `nocr_refresh` HttpOnly cookie achieves the same goal without JavaScript access.

### 2. A Single Global Auth API
- **Pros**: Simpler implementation.
- **Cons**: Did not support backends (which don't run in the browser and cannot fetch same-origin cookies) or independent browser tabs securely without redirection flows.
- **Rejected**: A hybrid approach supporting both direct header injection and redirection-based endpoints covers all relevant integration models.

### 3. Silent SSO via Hidden Iframe (`prompt=none`)
- **Pros**: Standard OIDC silent authentication without storing refresh tokens.
- **Cons**: Relies on third-party cookies, which are increasingly blocked by modern browsers (Safari ITP, Firefox strict mode, Chrome 3PCD). Requires OIDC provider to support `prompt=none`. Complex error handling.
- **Rejected**: Unreliable across browsers and increasingly non-functional. The proxy-level refresh is browser-independent.

### 4. Redirect-Only Recovery (Reactive)
- **Pros**: No timer; simple implementation.
- **Cons**: Disruptive — user is redirected mid-session; in-flight operations and unsaved state are lost.
- **Rejected as primary mechanism**: Demoted to last-resort fallback (Section 3.D) for when both access token and refresh token have expired. The proxy-level refresh handles the common case transparently.

### 5. Client-Side Popup Authentication
- **Pros**: Preserves main window state; works when third-party cookies are blocked.
- **Cons**: Popups are blocked by browsers unless triggered by user gesture; complex cross-window postMessage coordination; requires downstream apps to implement popup handling.
- **Rejected**: The proxy-level approach is simpler and requires zero downstream changes.

---

## Consequences

- When `AUTH_ENABLED=true`, identity and credential header injection is enabled by default for authenticated workspaces unless `nogoo9/workspace-auth-mode: "no-auth"` is declared; `token-api` (and header injection when `AUTH_ENABLED=false`) are opt-in via `nogoo9/workspace-auth-mode`.
- Backends in pods receive identity contexts automatically via request headers with zero required library setup.
- Frontends running in standalone tabs can retrieve the token via simple fetch or OAuth-compatible redirects.
- Redirect flows are secured against open redirects by validating hosts at the gateway boundary.
- **Token expiry is handled transparently** at the proxy level — downstream workspace applications require zero auth-related code.
- The gateway requires runtime network access to the OIDC provider's token endpoint for refresh exchanges.
- Refresh tokens are encrypted at rest in cookies — never stored in localStorage, server memory, or databases.
- The `offline_access` scope must be requested during OIDC authorization to receive refresh tokens.
- Logout clears all three cookies (`nocr_token`, `nocr_sess`, `nocr_refresh`).

## Amendments

| Date | Change |
|------|--------|
| 2026-12-15 | Documented `AUTH_ENABLED=true` default header injection, `AUTH_INJECT_WORKSPACE_JWT` gating, `no-auth` credential/identity header exemption, `${basePrefix}/` path scoping for `nocr_sess`/`nocr_refresh`, and definitive vs transient refresh error handling. |
| 2026-06-13 | Corrected §3A: refresh token encryption key derivation uses **HMAC-SHA256** (not HKDF-SHA256). Updated domain separation label from `"nocr_refresh"` to `"nocr_refresh_encryption"` to match the implementation in `src/k8s/session.ts`. |
