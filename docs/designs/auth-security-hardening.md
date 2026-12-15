# App-Layer Auth, Session, UI, Proxy Boundary, Issue #33, CodeQL, and OpenSSF Hardening

*   **Author:** Eterna2
*   **Status:** Proposed
*   **Date:** 2026-12-11

--------------------------------------------------------------------------------

## Overview

`@nogoo9/no-crd` is an MCP server, embedded Web UI, and HTTP/WebSocket workspace reverse proxy that runs on-demand user sandboxes in Kubernetes without installing Custom Resource Definitions (CRDs). Because clusters with restricted permissions often prohibit CRDs and Secrets RBAC, `@nogoo9/no-crd` enforces multi-tenant isolation, custom OIDC claim mapping, stateless cookie sessions (`nocr_sess`), encrypted refresh-token rotation (`nocr_refresh`), and workspace credential delivery (`inject-headers`, `token-api`) directly at the application and proxy layers.

This design hardens those application-layer boundaries, repairs broken Web UI and split-network OIDC authentication flows, enforces stricter cookie TTL caps (GitHub Issue #33), closes the 6 open CodeQL alerts and file-based OpenSSF Scorecard gaps, and consolidates unit and 3-replica k3d end-to-end verification across all supported auth configurations.

## The Problem

Codebase inspection and multi-lens review identified four interlocking groups of defects:

1.  **Authentication Bypass & Privilege Escalation Paths**
    *   Every MCP tool handler trusts a caller-supplied `jwtPayload` tool argument ahead of the server-verified `requestContextStore`, letting any authenticated caller forge admin claims when `AUTH_ENABLED=true`.
    *   Scope enforcement (`hasRequiredScope`) fails open whenever a token or reconstructed `nocr_sess` session omits `scope`/`scp`, letting un-scoped tokens or session cookies bypass `AUTH_REQUIRED_READ_SCOPE`, `AUTH_REQUIRED_WRITE_SCOPE`, and `AUTH_REQUIRED_ADMIN_SCOPE`.
    *   The peer session-key endpoint (`/internal/session-key`) is mounted on the public HTTP port (`3000`) behind Ingress and accepts a guessable `X-Nogoo9-Internal: <namespace>` header, while workspace pods run in the same namespace and can supply arbitrary labels to spoof peer identity.
    *   JWT verification selects signature algorithms from untrusted token headers without binding them to configured key material, skips `exp === 0` and `nbf` checks, skips `iss` validation, accepts introspection responses unless `active === false`, and compares session HMACs without constant-time equality.

2.  **Custom JWT Claim Drift & Multi-Tenant Kubernetes Identity Gaps**
    *   `AUTH_SUB_JSONPATH`, `AUTH_ROLES_JSONPATH`, and `AUTH_SCOPE_JSONPATH` are parsed inconsistently across `jwt-parser.ts`, `k8s/auth.ts`, `k8s/session.ts`, HTTP proxy, WebSocket proxy, and the Web UI. Some paths hardcode `.sub` or `.realm_access.roles`, breaking custom IdP layouts such as `$.custom_user_id`, `$.custom_roles`, or bracketed claims.
    *   `setJsonPathValue` in session reconstruction splits only on `.` without prototype-pollution guards (`__proto__`, `constructor`, `prototype`), failing on bracketed JSONPaths.
    *   Non-Kubernetes-label-safe `userSub` values cause 422 Pod creation failures or login loops if rejected as `401`, while valid label-safe IDs containing uppercase letters or underscores still fail RFC 1123 lowercase DNS Pod naming in `spawn_workspace`. A pre-existing parameter bug in `spawn_workspace` also passes `userSub` into `provisionServiceAccount`'s `roleArn` argument.

3.  **Broken BFF Refresh, Cookie Handling, & Standalone Web UI Flows**
    *   Sequential `reply.header("Set-Cookie", ...)` calls in `src/server/auth.ts` and `src/server/routes/proxy.ts` overwrite prior cookies, dropping `nocr_sess`, rotated `nocr_refresh`, or upstream workspace cookies. Cookies omit `Secure` over HTTPS, and `PROXY_TOKEN_COOKIE_TTL` / `PROXY_REFRESH_COOKIE_TTL` act as fallbacks instead of upper-bound caps (Issue #33).
    *   `OAUTH_TOKEN_URL` takes precedence over `OAUTH_SERVER_TOKEN_URL`, causing server-side refresh inside Kubernetes pods to call `localhost:8080` instead of the cluster Keycloak service.
    *   The Web UI PKCE login prefers `id_token` over `access_token` (failing scope and audience checks), never posts `refresh_token` to `POST /auth/set-refresh`, omits OAuth `state` CSRF validation, leaves ADR-017 `redirect_uri` recovery unwired, omits `rolesJsonPath` and `scopeJsonPath` from browser config, and calls `handleLogout` without awaiting or clearing `403` error states cleanly.
    *   Workspaces with `nogoo9/auth-require-token="true"` fail with `401` whenever a valid `nocr_sess` cookie skips transparent `nocr_refresh`, `POST /route/:workspaceId/_auth/refresh` lacks workspace/mode/ownership guards, and `GET /logout` allows CSRF logouts and unauthenticated Kubernetes pod listing.

4.  **Proxy Trust Boundary Leaks, CodeQL/Scorecard Gaps, & Verification Blind Spots**
    *   HTTP and WebSocket proxies clone incoming headers without stripping client-forged `x-user-*`, `x-forwarded-user`, `x-forwarded-email`, or `x-workspace-jwt` headers and leak gateway `nocr_sess`, `nocr_refresh`, and `nocr_token` cookies to workspace pods.
    *   `ws-proxy.ts` duplicates HTTP proxy logic with missing checks (`nocr_sess`, `auth-require-token`, `AUTH_ADMIN_USERS`, `AUTH_ROLES_JSONPATH`, `api.method`, path normalization), skips CRLF validation, and logs raw `Authorization`/`Cookie` headers at `INFO`.
    *   `X-Forwarded-*` headers are trusted unconditionally without `TRUST_PROXY`, enabling rate-limit, audience, and cookie `Secure` spoofing.
    *   Six open CodeQL alerts (disabled TLS checks and command interpolation in `scripts/run-antigravity-test.ts`, raw error exposure in `static.ts` and `themes.ts`), unpinned Docker/workflow dependencies, missing `.github/dependabot.yml`, a 3,418-line monolithic `src/server/index.test.ts`, and k3d manifests that grant `secrets` RBAC (bypassing peer discovery) and assign `mcp:write`/`nogoo9:admin` to `readuser` prevent reliable security verification.

## Goals

*   Enforce verified request-context identity (`requestContextStore`) on all MCP tools when `AUTH_ENABLED=true`, fail-closed scope and JWT checks (`alg`, `exp`, `nbf`, `iss`, `aud`, `active === true`, `timingSafeEqual`), and consistent `AUTH_ADMIN_USERS` enforcement across MCP, HTTP proxy, and WebSocket proxy.
*   Unify `AUTH_SUB_JSONPATH`, `AUTH_ROLES_JSONPATH`, and `AUTH_SCOPE_JSONPATH` extraction across backend, session cookies, proxies, and Web UI; enforce K8s label-safe `userSub` validation (`403` on invalid values), DNS-1123 lowercase Pod naming, and `provisionServiceAccount` argument correctness.
*   Preserve all `Set-Cookie` headers across auth hooks and proxy responses, add `AUTH_COOKIE_SECURE=auto|true|false` backed by `TRUST_PROXY`, enforce Issue #33 `min()` TTL clamping with `NaN`/`<= 0` guards, fix `OAUTH_SERVER_TOKEN_URL` server precedence, and keep `nocr_sess` sliding lifetime decoupled from short access-token `exp`.
*   Isolate `/internal/session-key` onto a dedicated pod-internal port (`INTERNAL_PORT`, excluded from Service/Ingress), disabled when env or K8s Secret provides the key, with workspace-pod exclusion, reserved-label blocking, normalized sibling-pod IP verification, and proxy-header rejection.
*   Unify HTTP and WebSocket workspace authorization, path normalization, `workspaceId` validation, upstream header/cookie scrubbing, `_auth/*` endpoint guards, and `POST`-only `/logout` (`405` on `GET`).
*   Fix Web UI PKCE (`access_token || id_token`, `POST /auth/set-refresh`, OAuth `state`, ADR-017 `redirect_uri`), custom JSONPath parity, logout error recovery, and HTML/script XSS sinks.
*   Resolve all 6 open CodeQL alerts, related static-analysis sinks, and file-based OpenSSF Scorecard items.
*   Consolidate unit and E2E test suites and verify every auth configuration—especially JWT user-field variants and no-`secrets`-RBAC `INTERNAL_PORT` peer discovery—against the 3-replica k3d cluster.

## Non-Goals

*   GitHub repository-level Scorecard settings (`BranchProtectionID`, `CodeReviewID`, `FuzzingID`, `CIIBestPracticesID`).
*   Feature Issues `#13` (private registry pull secrets) and `#14` (configurable `DISABLED_TOOLS`/`ENABLED_TOOLS`).
*   Upstream Bun runtime compatibility tracking (Issue `#3`).
*   Synthetic hashing or lossy encoding of non-K8s-label-safe `userSub` claims into labels.

## Open Questions

*   **Host k3d execution readiness:** Docker Desktop's Windows engine and WSL2 `Ubuntu` Docker integration were not active during brainstorming. They must be enabled before running the k3d E2E suite.
*   **Legacy `nocr_sess` rollout window:** Confirm whether immediate invalidation of pre-upgrade `nocr_sess` cookies lacking `scopes` (forcing `nocr_refresh` or login) is acceptable during rolling upgrades, or whether any special transition behavior is expected.

## Critical User Journeys (CUJs)

### CUJ 1: Browser OIDC PKCE Login, Custom JWT Claims, and Workspace Launch

*   **Given**: `AUTH_ENABLED=true`, custom claim mappings (`AUTH_SUB_JSONPATH=$.custom_user_id`, `AUTH_ROLES_JSONPATH=$.custom_roles`), `AUTH_COOKIE_SECURE=auto`, and a Keycloak realm issuing `access_token`, `id_token`, and `refresh_token` for users with varying scopes/roles.
*   **When**: A user signs into `/nocr/ui` via OIDC PKCE and launches or interacts with a workspace.
*   **Then**: The UI validates `state`, selects `access_token`, posts `refresh_token` to `POST /nocr/auth/set-refresh`, resolves `getDisplayUser()` and `checkTemplateAccess()` using the injected `subJsonPath`/`rolesJsonPath`/`scopeJsonPath`, omits `args.jwtPayload` from MCP tool calls, and receives their own workspaces (creating Pods with lowercase DNS-1123 names even if `custom_user_id` contains uppercase letters or underscores). If `custom_user_id` fails K8s label-value rules, the gateway returns `403 Forbidden` naming `AUTH_SUB_JSONPATH` and the UI offers `"Logout"` instead of looping to SSO.

### CUJ 2: Short-Lived Access Token Expiry, Issue #33 TTL Clamping, and `auth-require-token` Auto-Refresh

*   **Given**: An operator configures `PROXY_TOKEN_COOKIE_TTL=120` and `PROXY_REFRESH_COOKIE_TTL=3600` while the IdP issues a 30s `access_token` (`exp`) and a 7200s `refresh_expires_in`, and a workspace has `nogoo9/auth-require-token="true"` or `token-api`.
*   **When**: The user authenticates, lets the 30s access token expire, and reloads the workspace HTTP route or triggers `POST /nocr/route/:workspaceId/_auth/refresh`.
*   **Then**: `nocr_token` `Max-Age` is `min(30, 120)` and `nocr_refresh` `Max-Age` is `min(7200, 3600)` while `nocr_sess` keeps `PROXY_SESSION_TTL`. On expiry, the server performs backchannel refresh using `OAUTH_SERVER_TOKEN_URL`, merges all updated `Set-Cookie` headers (`nocr_sess`, rotated `nocr_refresh`, `nocr_token`) without dropping any cookie, emits `x-refreshed-token` for UI sync, and succeeds on `auth-require-token` workspaces without false `401` errors.

### CUJ 3: Strict Multi-Tenant & Privilege Isolation Across MCP, HTTP Proxy, and WebSocket Proxy

*   **Given**: Authenticated users `readuser` (read scope/role only) and `writeuser` (write scope/role), an `admin` user, and a workspace owned by `writeuser` with path-specific `nogoo9/api.*` visibility (`admin`, `scope:...`, `private`) and `inject-headers`.
*   **When**: `readuser` sends forged `args.jwtPayload` on MCP tools, omits scopes, or targets `writeuser`'s workspace via HTTP or WebSocket using path traversal (`/../stats`), spoofed `x-user-sub` / `x-workspace-jwt` / `X-Forwarded-*` headers, or gateway `nocr_*` cookies.
*   **Then**: MCP tools ignore `args.jwtPayload` and deny `readuser`; un-scoped tokens fail closed (`403`); HTTP and WebSocket proxies normalize paths identically and block traversal/cross-tenant access (`403`); `ws-proxy` supports valid `nocr_sess` for authorized owners without logging `Authorization` or `Cookie` headers; and upstream workspace pods receive only verified identity headers with `nocr_sess`, `nocr_refresh`, `nocr_token`, and forged `x-user-*` headers stripped.

### CUJ 4: Zero-Extra-RBAC 3-Replica Session Key Convergence on `INTERNAL_PORT`

*   **Given**: A 3-replica `@nogoo9/no-crd` deployment without `PROXY_SESSION_SECRET` and without Kubernetes `secrets` RBAC, configured with `PORT=3000` and `INTERNAL_PORT=3001` (excluded from Service and Ingress).
*   **When**: All three replicas start concurrently, a workspace pod in the same namespace attempts to register `app=nogoo9-mcp` or probe port `3001`, and an external client queries `/internal/session-key` through Ingress.
*   **Then**: Spawned workspace pods cannot claim reserved `app` or `nogoo9/*` labels; the leader binds `INTERNAL_PORT` before readiness and followers converge on the same signing key without `ECONNREFUSED` deadlocks; `/internal/session-key` rejects Ingress callers (`404` on port `3000`), proxy headers, non-matching `X-Nogoo9-Internal`, and workspace pod IPs; and `nocr_sess` cookies minted by any replica verify across all three replicas.

### CUJ 5: Explicit Logout, Deep-Link Recovery (ADR-017), and Static/Supply-Chain Verification

*   **Given**: An authenticated browser session, an unauthenticated deep link to `/nocr/route/<workspaceId>/`, and the hardened repository build/CI configuration.
*   **When**: The user opens the deep link, logs in, and later logs out via the UI or sends `GET /nocr/logout`, and local/CI verification runs (`bun test`, `lint`, `typecheck`, `build`, CodeQL, Scorecard checks, and k3d E2E).
*   **Then**: The deep link preserves same-origin `redirect_uri` across PKCE login and returns the user to their workspace; `POST /nocr/logout` clears session/refresh/workspace cookies with matching `Secure` flags while `GET /nocr/logout` returns `405 Method Not Allowed`; static/theme/test scripts no longer leak stack traces, disable TLS checks, or build shell strings; workflow/container dependencies are pinned; and all consolidated unit and k3d E2E suites pass.

## Technical Plan (Architecture)

### 1. System & Trust-Boundary Overview

The gateway separates external traffic (`PORT=3000`, routed through Kubernetes Service and Ingress) from internal peer key-exchange traffic (`INTERNAL_PORT=3001`, pod-to-pod only, never exposed on Service or Ingress). External HTTP and WebSocket workspace requests share one policy and header-scrubbing kernel (`src/server/proxy-common.ts`) so authentication, path normalization, ownership checks, and credential isolation match across transports.

```mermaid
flowchart TD
    Client["Browser / MCP Client"] --> Ingress["Ingress / Reverse Proxy"]
    Ingress -->|"PORT 3000 + TRUST_PROXY"| Public["Public Fastify Server (src/server/index.ts)"]
    Public --> AuthHook["Auth & Session PreHandler (src/server/auth.ts)"]
    AuthHook -->|"OAUTH_SERVER_TOKEN_URL"| IdP["OIDC IdP / Keycloak"]
    AuthHook --> McpRoutes["MCP & Auth Routes (src/server/routes/mcp.ts)"]
    McpRoutes -->|"AsyncLocalStorage Only"| McpTools["MCP Tools (spawner, pods, templates, namespace)"]
    AuthHook --> ProxyCommon["Unified Proxy Kernel (src/server/proxy-common.ts)"]
    ProxyCommon --> HttpProxy["HTTP Proxy (src/server/routes/proxy.ts)"]
    ProxyCommon --> WsProxy["WS Proxy (src/server/ws-proxy.ts)"]
    HttpProxy -->|"Scrubbed Headers & Cookies"| Pods["Workspace Pods (nogoo9/type=workspace)"]
    WsProxy -->|"Scrubbed Headers & Cookies"| Pods

    Sibling["Sibling Gateway Pod (Non-Workspace)"] -->|"INTERNAL_PORT 3001"| Internal["Internal Key Listener (createInternalApp)"]
    Internal -->|"X-Nogoo9-Internal + Pod IP Check"| K8sApi["K8s CoreV1Api (pods:list)"]
```

### 2. Authentication, JWT Verification, & Unified Claim Engine

1.  **Key-Material-Bound Signature Verification (`src/k8s/auth.ts`):**
    *   When `JWT_VERIFICATION_REQUIRED=true`, algorithm selection is bound to configured verification material rather than trusting `header.alg`: `HS256` is allowed only when `JWT_SECRET` is configured without asymmetric verification keys; `RS256` and `ES256` are allowed only when `JWT_PUBLIC_KEY` or `JWKS_URI` is configured. Unlisted algorithms, `alg: "none"`, or missing `alg` fail immediately with `401`.
    *   JWKS resolution enforces a `5000ms` `AbortSignal.timeout`, requires `header.kid` to match `jwk.kid` when keys carry `kid` (no `undefined === undefined` match), checks `jwk.kty` / `jwk.alg` / `jwk.crv` compatibility with `header.alg`, and performs a rate-limited cache refresh when an unknown `kid` arrives.
2.  **Mandatory Claim Checks & Introspection (`src/k8s/auth.ts`):**
    *   `exp` is required when `JWT_VERIFICATION_REQUIRED=true` and rejects `exp <= now` (including `exp === 0`).
    *   `nbf`, when present, rejects `now + 30 < nbf` (or `now < nbf - skewSeconds`).
    *   `iss`, when `AUTH_ISSUER` (`JWT_ISSUER`) is non-empty, must match `payload.iss`.
    *   `aud` validates against `JWT_AUDIENCE`, then `OAUTH_CLIENT_ID`, then `${proto}://${host}${basePrefix}` derived from `TRUST_PROXY`-verified headers.
    *   RFC 7662 introspection uses a `5000ms` timeout and requires `data?.active === true`.
3.  **Unified `jsonpath-plus` Claim Engine & K8s Identity Validation (`src/auth/jwt-parser.ts`):**
    *   `extractUserIdentity`, `extractUserRoles`, and a new `extractUserScopes` all evaluate JSONPath expressions using `jsonpath-plus` with `eval: false`. Default fallbacks (`$.scp` for `$.scope`; `$.roles` / `$.realm_access.roles` for `$.realm_access.roles`) run only when the configured path is the default value.
    *   Extracted `userSub` must be `1–63` characters matching `^([A-Za-z0-9]([A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?)$`. Non-matching values throw a typed `InvalidUserIdentityError` mapped to non-retriable `403 Forbidden` (not `401`, preventing browser redirect loops) naming `AUTH_SUB_JSONPATH` and the allowed character set.
    *   `spawn_workspace` and `upgrade_workspace` derive Pod names through a shared `toDns1123Label()` helper (`[a-z0-9-]`, lowercase, max `63` chars) so valid label-safe IDs with uppercase letters or underscores succeed in Kubernetes. `spawn_workspace` also fixes the `provisionServiceAccount(coreApi, ns, id, roleArn, userSub)` call so `userSub` is passed in the fifth argument rather than `roleArn`.
    *   `hasRequiredScope` fails closed (`false`) whenever a required scope is configured and missing; `AUTH_ADMIN_USERS` (`isAdminUser()`) is applied identically across MCP tools, templates, HTTP proxy, and WebSocket proxy.
4.  **MCP Tool Request-Context Isolation (`src/mcp/*`):**
    *   When `config.auth.enabled` is `true`, `resolveActiveJwt()` and all handlers in `spawner`, `pods`, `templates`, and `namespace` read caller `jwtPayload` exclusively from `requestContextStore.getStore()?.jwtPayload`, ignoring any `args.jwtPayload` supplied in JSON-RPC arguments.

### 3. Stateless Session, Refresh Rotation, Cookie Engine, & Issue #33

1.  **Session Payload & Constant-Time Verification (`src/k8s/session.ts`):**
    *   `SessionPayload` stores `{ sub: string, roles: string[], scopes: string[], iat: number, exp: number }`.
    *   `createSessionCookie()` extracts `sub`, `roles`, and `scopes` via the unified `jsonpath-plus` extractors and validates `sub` against K8s label rules before signing.
    *   `verifySessionCookie()` compares HMAC-SHA256 digests with `crypto.timingSafeEqual` (checking equal buffer lengths first), validates `typeof payload.exp === "number" && payload.exp > now`, validates `payload.sub`, and rejects legacy cookies missing `Array.isArray(payload.scopes)` (returning `null` so `preHandler` falls back to `nocr_refresh` or `401` rather than trapping users on `403`).
    *   `setJsonPathValue()` parses dot and bracketed JSONPath segments safely while rejecting `__proto__`, `constructor`, and `prototype`. In addition, verified session payloads carry a canonical non-enumerable or internal symbol/property alongside reconstructed paths so non-dot `jsonpath-plus` expressions never mismatch between Bearer and `nocr_sess` requests.
2.  **Cookie Preservation, `AUTH_COOKIE_SECURE`, & Split-Network Token URL (`src/auth/cookies.ts`, `src/config/auth.ts`, `src/server/auth.ts`):**
    *   A shared `formatCookie(name, value, options, isSecure)` and `appendSetCookie(reply, cookies)` helper handles every `Set-Cookie` emission and deletion (`auth.ts`, `proxy.ts`, `proxy-auth.ts`, `mcp.ts`), merging existing `reply.getHeader("set-cookie")` arrays so gateway cookies and upstream workspace cookies never overwrite one another.
    *   `AUTH_COOKIE_SECURE` accepts `auto` (default), `true`, or `false` (validated on config read). Under `auto`, `; Secure` is added whenever `config.tls.cert` is active or `TRUST_PROXY`-verified request protocol is `https`. Cookie deletion emits matching `; Secure` attributes.
    *   Server-side `getTokenEndpoint()` prioritizes `OAUTH_SERVER_TOKEN_URL` over `OAUTH_TOKEN_URL`, while `uiConfig.oauth.tokenUrl` reads `OAUTH_TOKEN_URL`.
    *   Gateway responses keep emitting `x-refreshed-token` for `src/ui/fallback.ts` token synchronization; CORS configuration warns or rejects invalid wildcard `*` paired with `CORS_ALLOW_CREDENTIALS=true`.
3.  **Issue #33 TTL Clamping (`src/auth/cookies.ts`, `src/config/auth.ts`):**
    *   `computeTokenCookieTtl(jwtPayload)` returns `0` when `jwtPayload.exp - now <= 0`, and returns `Math.min(remaining, config.auth.tokenCookieTtlSeconds)` when both are positive.
    *   `computeRefreshCookieTtl(refreshExpiresIn)` returns `Math.min(refreshExpiresIn, config.auth.refreshCookieTtlSeconds)` when both are positive.
    *   Numeric TTL config getters (`PROXY_SESSION_TTL`, `PROXY_TOKEN_COOKIE_TTL`, `PROXY_REFRESH_COOKIE_TTL`) validate finite positive numbers and reject `NaN` or `<= 0`. `nocr_sess` continues using `PROXY_SESSION_TTL` per ADR-002 so short access tokens (e.g., `30s`) remain bridged during active sessions.

```mermaid
sequenceDiagram
    participant Browser as Browser / UI
    participant Auth as Auth PreHandler
    participant Proxy as Proxy Common
    participant IdP as Keycloak (OAUTH_SERVER_TOKEN_URL)

    Browser->>Auth: GET /nocr/route/ws1/ (nocr_sess + nocr_refresh, expired nocr_token)
    Auth->>Auth: Verify nocr_sess (scopes valid)
    Proxy->>Proxy: Detect nogoo9/auth-require-token=true and missing raw token
    Proxy->>Auth: Trigger singleflight refresh via nocr_refresh
    Auth->>IdP: POST token_endpoint (grant_type=refresh_token)
    IdP-->>Auth: New access_token (exp=30s) + rotated refresh_token (refresh_expires_in=7200s)
    Auth->>Auth: Compute min() TTLs + build nocr_sess, nocr_refresh, nocr_token
    Auth-->>Browser: Forward to pod + appendSetCookie(all 3) + x-refreshed-token
```

### 4. Dedicated `INTERNAL_PORT` Peer Discovery Architecture

1.  **Separate Internal Listener (`src/config/server.ts`, `src/server/index.ts`, `src/k8s/session.ts`):**
    *   Add `internalPort` (`INTERNAL_PORT`, default `3001`, CLI `--internal-port`) to `serverSchema`. Remove `/internal/session-key` from `createFastifyApp()` on `PORT`.
    *   Add `createInternalApp(deps)` hosting only `GET /internal/session-key`. In `startHttpServer()`, resolve env and K8s Secret steps first; start the internal HTTP listener on `HOST:INTERNAL_PORT` **only** when neither env nor K8s Secret resolved the session key, and bind it as soon as the leader generates its key (before public readiness) so concurrently booting followers converge without `ECONNREFUSED`. `handleWebRequest()` and `stdio` mode never bind `INTERNAL_PORT`. `resetMcpServer()` and `SIGTERM` close both public and internal servers.
2.  **Three-Layer Peer Verification & Pod-Label Hardening:**
    *   `GET /internal/session-key` rejects any request containing proxy headers (`x-forwarded-for`, `x-forwarded-host`, `x-forwarded-proto`, `x-real-ip`, `forwarded`, `via`), compares `X-Nogoo9-Internal` against the deployment namespace via `crypto.timingSafeEqual`, normalizes `request.raw.socket.remoteAddress` (stripping `::ffff:`), and verifies membership in active non-workspace sibling pod IPs (`listNamespacedPod` with derived `app=<label>`, cached briefly and refreshed on miss).
    *   Both `resolveSessionSecret()` leader/peer selection and the internal endpoint allowlist filter out pods carrying `nogoo9/type=workspace` or `nogoo9/managed-by=nogoo9-spawner`.
    *   `spawn_workspace` and `create_pod` reject user-supplied `labels` containing `app` or any `nogoo9/*` key before creating Pods.

### 5. Unified HTTP & WebSocket Proxy Core, `_auth/*`, & Logout

1.  **Shared `src/server/proxy-common.ts` Kernel:**
    *   Replace duplicated pod lookup, API matching, auth/session checks, visibility ACL evaluation, `SUBFOLDER` handling, and header rewriting across `src/server/auth.ts`, `src/server/routes/proxy.ts`, and `src/server/ws-proxy.ts` with shared helpers: `authorizeAndResolveWorkspaceProxy()` and `buildSanitizedUpstreamHeaders()`.
    *   Validate `:workspaceId` against `^[a-zA-Z0-9_-]{1,63}$` before any K8s `labelSelector` or `Set-Cookie` `Path` interpolation.
    *   Percent-decode and `posix.normalize` request subpaths (rejecting `..`, encoded `%2e` / `%2f` traversal segments, non-`/` boundaries after `:workspaceId`, and `\r`/`\n` characters) before matching `nogoo9/api.<name>.path` + `api.method` and before upstream forwarding.
    *   Align WebSocket upgrades with HTTP: honor `nocr_sess` (unless `nogoo9/auth-require-token="true"`), `AUTH_ADMIN_USERS`, `AUTH_ROLES_JSONPATH`, `api.method`, and structured `401`/`403` error status lines; remove dead `wsServerOptions` / `wsClientOptions` from `src/server/routes/proxy.ts`.
    *   Scrub inbound `x-user-sub`, `x-user-roles`, `x-workspace-jwt`, `x-forwarded-user`, `x-forwarded-email`, and gateway cookies (`nocr_sess`, `nocr_refresh`, `nocr_token`) from the forwarded `Cookie` header unconditionally before conditionally injecting verified identity headers. Redact `Authorization`, `x-workspace-jwt`, and `Cookie` headers from `ws-proxy.ts` logs.
2.  **Workspace `_auth/*` & `/logout` Endpoints (`src/server/routes/proxy-auth.ts`, `src/server/routes/mcp.ts`):**
    *   `GET /route/:workspaceId/_auth/token`: uses verified `request.jwtPayload` and `extractUserRoles` / `extractUserScopes`, returning `{ token, session: { sub, roles, scopes, iat, exp } }`.
    *   `GET /route/:workspaceId/_auth/authorize`: validates `response_mode` (`"query"` | `"fragment"`), rejects backslashes and control chars, constrains `redirect_uri` to same-origin `${basePrefix}/route/${workspaceId}` (or `${basePrefix}/route/${workspaceId}/...`), and returns `401` if no raw `token` is present.
    *   `POST /route/:workspaceId/_auth/refresh`: validates `workspaceId`, requires `AUTH_ENABLED=true`, fetches the workspace pod, checks `token-api` mode, exchanges `nocr_refresh`, verifies workspace visibility/ownership on the refreshed identity (bypassing `auth-require-token` rejection), appends merged `Set-Cookie` headers, and returns generic unauthorized errors on failure.
    *   `POST /logout` and `POST /mcp/logout`: clear cookies with matching `Secure` flags and query pods for per-workspace cookie clearing only when `request.jwtPayload` is authenticated. `GET /logout` and `GET /mcp/logout` return `405 Method Not Allowed` with `Allow: POST`. Deduplicate the double `/.well-known/oauth-protected-resource` handler.

### 6. Standalone & Embedded Web UI Architecture (`src/ui/*`)

1.  **PKCE & Session Sync (`src/ui/app.tsx`):**
    *   Generate and verify `nocr_oauth_state` in `sessionStorage` during PKCE login (`handleLogin` and callback).
    *   Switch token selection at code exchange from `data.id_token || data.access_token` to `data.access_token || data.id_token`.
    *   When `data.refresh_token` is returned, `POST ${basePath}/auth/set-refresh` with `{ refresh_token, refresh_expires_in }`.
    *   Wire ADR-017 `/?redirect_uri=...` recovery via `isSafeRedirectUri` and `sessionStorage.nocr_post_login_redirect_uri`.
2.  **Claim-Path Parity, Tool Calls, & Recovery (`src/ui/index.ts`, `src/ui/utils.ts`, `src/ui/components/*`):**
    *   Inject `rolesJsonPath` and `scopeJsonPath` alongside `subJsonPath` into `window.__NOCR_OAUTH_CONFIG__`.
    *   Upgrade `getValueByJsonPath()` to parse dot and bracket JSONPath segments safely with `Object.hasOwn` and prototype-key guards (`__proto__`, `constructor`, `prototype`). Update `SystemInfoModal` to read configured paths instead of hardcoded fields.
    *   Remove `jwtPayload` tool arguments from `app.callServerTool` calls in `src/ui/app.tsx` and `WorkspaceConsoleView.tsx`.
    *   Update `handleLogout` to `await` a single `POST ${basePath}/logout` call, add a `"Logout"` action to the `"Connection Failed"` view, replace `.innerHTML` with `.textContent` in `src/ui/error.template.html`, and escape `<title>` and `<` (`\u003c`) inside injected `<script>` JSON in `src/ui/index.ts`.

### 7. Proxy Trust, Static-Analysis Sinks, OpenSSF Scorecard, & Consolidated Test Architecture

1.  **Trusted Proxy, Filesystem, & CodeQL Fixes:**
    *   Add `TRUST_PROXY` (`src/config/server.ts`) wired into Fastify `trustProxy` so `request.ip`, `request.protocol`, and `getRequestHostAndProto()` ignore untrusted `X-Forwarded-*` headers. Apply rate limits across `/mcp`, `/logout`, `/auth/set-refresh`, `/permissions`, `/route/:workspaceId/*`, and `/internal/session-key`.
    *   Enforce `path.relative` / `resolved + path.sep` containment in `readThemeCssFile()` and `readLocalTemplate()`, case-insensitive `/docs/` traversal checks, generic `500` error bodies in `static.ts` and `themes.ts` (CodeQL `#5`, `#36`, `#46`), `node:crypto` random bytes in `uuidv7()` and `upgrade.ts`, `"nogoo9"` default in `src/config/k8s.ts`, and `NODE_TLS_REJECT_UNAUTHORIZED` removal + `execFileSync` arrays + repaired imports in `scripts/run-antigravity-test.ts` (CodeQL `#1`, `#7`, `#8`).
2.  **File-Based OpenSSF Scorecard Fixes:**
    *   Add top-level `permissions` (`contents: read` / `{}`) in `.github/workflows/{ci,docs,publish}.yml`, checksum/version pin downloads in `.github/workflows/{gha-security,publish}.yml`, pin base images by `@sha256:` in `Dockerfile` and `Dockerfile.agent` with `--frozen-lockfile`, add `.github/dependabot.yml` (`npm`, `docker`, `github-actions`), and update `SECURITY.md`.
3.  **Consolidated Tests & k3d 3-Replica Setup:**
    *   Split `src/server/index.test.ts` into focused module suites (`auth`, `proxy`, `proxy-auth`, `internal-session-key`, `routes`), add `src/auth/cookies.test.ts` and `src/auth/jwt-parser.test.ts`, expand `src/ui/utils.test.ts`, migrate MCP tool tests to `requestContextStore.run(...)`, and update `src/k8s/auth.test.ts` for fail-closed scopes.
    *   Extract shared E2E helpers across `scripts/test-e2e-*.ts`, fix `infra/k3d/manifests/keycloak/realm-configmap.yaml` (`defaultClientScopes` narrowed so `readuser` has only read scopes), add `INTERNAL_PORT=3001` to `infra/k3d/manifests/mcp/deployment.yaml` (keeping `service.yaml`/`ingress.yaml` on `3000`), add `kubectl rollout status` wait to `infra/k3d/bootstrap.sh`, and expand `scripts/test-e2e-auth.ts` to verify all auth configurations, JWT user-field variants, UI/BFF refresh, WS proxy, and a no-`secrets`-RBAC 3-replica `INTERNAL_PORT` peer-discovery pass.

## Alternatives Considered

### Alternative A: Keep `hasRequiredScope` Fail-Open Behind an Opt-In `AUTH_STRICT_SCOPES=true` Flag

*   **Pros**: Avoids breaking existing deployments whose IdP omits `scope`/`scp` claims while leaving default `AUTH_REQUIRED_READ_SCOPE` / `AUTH_REQUIRED_WRITE_SCOPE` values set.
*   **Cons**: Leaves authorization bypass active by default whenever a caller presents a token or legacy session without a scope claim.
*   **Reason for Rejection**: Rejected by author: leaves broken authorization open by default. Operators whose IdP omits scopes can opt out explicitly by setting `AUTH_REQUIRED_*_SCOPE=""`.

### Alternative B: Hash or Encode Non-Kubernetes-Label-Safe `AUTH_SUB_JSONPATH` Claims into Labels

*   **Pros**: Accepts arbitrary IdP formats (`alice@company.com`, `auth0|12345`, strings over 63 characters) without Kubernetes Pod label validation errors.
*   **Cons**: Introduces label-to-annotation divergence (`nogoo9/user-sub` label vs. annotation) and breaks client-side UI ownership matching (`ws.userSub === getDisplayUser()`) unless every workspace listing, selector, and UI comparison is rewritten around dual identifiers.
*   **Reason for Rejection**: Rejected by author: explicitly reject non-label-safe user IDs with HTTP `403` naming `AUTH_SUB_JSONPATH` while keeping Pod names DNS-1123 lowercase-safe, preserving direct UI `ws.userSub === getDisplayUser()` parity.

### Alternative C: Drop Peer Discovery (`/internal/session-key`), Keep It on Port `3000`, or Authenticate via Kubernetes `TokenReview`

*   **Pros**: Dropping peer discovery removes the internal HTTP endpoint; keeping port `3000` avoids a second listener; `TokenReview` provides cryptographic pod identity.
*   **Cons**: Dropping peer discovery breaks multi-replica session sharing in locked-down clusters lacking `secrets` RBAC (ADR-003); keeping port `3000` leaves `/internal/session-key` reachable through Ingress routes targeting `/` (`infra/k3d/manifests/mcp/ingress.yaml`); `TokenReview` requires cluster-level `authentication.k8s.io/tokenreviews` RBAC.
*   **Reason for Rejection**: Rejected by author: dedicated pod-internal `INTERNAL_PORT` with workspace-pod exclusion, reserved-label blocking, normalized sibling-pod IP verification, and proxy-header rejection preserves ADR-003 zero-extra-RBAC while isolating off the public listener.

### Alternative D: Unconditional `Secure` Cookies or Relying Only on `TRUST_PROXY` Without `AUTH_COOKIE_SECURE`

*   **Pros**: Removes a configuration variable (`AUTH_COOKIE_SECURE`).
*   **Cons**: Unconditional `Secure` breaks plain-HTTP local development and `http://localhost:8080` k3d E2E tests; relying solely on `TRUST_PROXY` + `request.protocol` leaves operators without a fail-closed override if a TLS-terminating proxy strips or misconfigures `X-Forwarded-Proto`.
*   **Reason for Rejection**: Rejected by author: `AUTH_COOKIE_SECURE=auto|true|false` backed by `TRUST_PROXY` keeps local HTTP k3d working while letting production operators force `Secure` fail-closed.

### Alternative E: Remove `x-refreshed-token` Header or Defer File-Based OpenSSF Scorecard Fixes

*   **Pros**: Removes a custom response header and narrows the branch diff away from CI/container files.
*   **Cons**: Removing `x-refreshed-token` breaks `src/ui/fallback.ts` token synchronization after transparent refresh, causing the UI expiry timer to force unnecessary full-page OIDC redirects; deferring file-based Scorecard checks leaves the 6 CodeQL alerts and open supply-chain findings unpatched.
*   **Reason for Rejection**: Rejected by author: removing `x-refreshed-token` breaks `src/ui/fallback.ts` token sync after transparent refresh; keeping file-based Scorecard checks closes open supply-chain alerts in the same security pass while excluding repo-settings Scorecard items.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security & Privacy**:
    *   `ws-proxy.ts` and `auth.ts` never log raw `Authorization`, `x-workspace-jwt`, `Cookie`, or decrypted `nocr_refresh` values.
    *   Session HMAC verification (`verifySessionCookie`) and internal header comparison (`/internal/session-key`) use `crypto.timingSafeEqual` on equal-length buffers.
    *   `JSONPath` runs with `eval: false`; `setJsonPathValue` and `getValueByJsonPath` use `Object.hasOwn` and reject `__proto__`, `constructor`, and `prototype`.
    *   Proxies scrub inbound `x-user-*`, `x-forwarded-user`, `x-forwarded-email`, `x-workspace-jwt`, and gateway `nocr_*` cookies before forwarding to workspace pods.
    *   `readThemeCssFile` and `readLocalTemplate` enforce `path.sep` / `path.relative` directory containment; UI HTML/template rendering uses `.textContent` and escapes `<title>` and `<` (`\u003c`).
*   **Performance & Latency**:
    *   Transparent token refresh uses singleflight coalescing (`auth-singleflight.ts`) per decrypted refresh token to prevent IdP rotation races and duplicate network round-trips.
    *   Outbound OIDC discovery, token refresh, JWKS, and RFC 7662 introspection calls enforce `5000ms` timeouts.
    *   `INTERNAL_PORT` sibling-pod IP verification caches active non-workspace pod IPs briefly and refreshes only on miss so repeated internal polls do not amplify Kubernetes API load.
    *   Deduplicated `roles` and `scopes` arrays keep `nocr_sess` well under standard `4KB` Ingress cookie header limits.
*   **Rollout & Rollback**:
    *   Pre-upgrade `nocr_sess` cookies lacking `scopes` are rejected cleanly by `verifySessionCookie` (`null`), falling through to `nocr_refresh` or login rather than trapping users on `403`.
    *   Operators with TLS-terminating Ingresses should set `TRUST_PROXY` (and optionally `AUTH_COOKIE_SECURE=true`); operators using IdPs that do not issue OAuth scopes must set `AUTH_REQUIRED_READ_SCOPE=""` / `AUTH_REQUIRED_WRITE_SCOPE=""`.
    *   Changes introduce no CRDs or persistent schema migrations; rolling back only requires redeploying the prior container image.

--------------------------------------------------------------------------------

### Additional Resources

*   Architecture Decision Records: `ADR-002`, `ADR-003`, `ADR-005`, `ADR-011`, `ADR-013`, `ADR-014`, `ADR-016`, `ADR-017`, `ADR-019`, `ADR-020`, `ADR-021`, `ADR-022`, `ADR-023`, `ADR-025`, `ADR-027`, `ADR-028`.
*   Tracked Issue & Security Alerts: GitHub Issue `#33` (`feat: token refresh optional IdP override`), Open CodeQL Alerts `#1`, `#5`, `#7`, `#8`, `#36`, `#46`, and File-Based OpenSSF Scorecard checks.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Scope & File Boundary (Write Allowlist)

Only the repository-root-relative files listed below may be created or modified during implementation. Unlisted files—including `docs/deploy/rbac-permissions.md`, `docs/deploy/workspace-customization.md`, `docs/.vitepress/config.ts`, and MCP Zod `inputSchema` definitions in `src/mcp/spawner/index.ts`—remain unmodified (`jwtPayload` stays optional in Zod tool schemas for wire compatibility while handlers ignore caller values).

*   **Modify (Source & Scripts):** `src/config/auth.ts`, `src/config/server.ts`, `src/config/k8s.ts`, `src/auth/cookies.ts`, `src/auth/jwt-parser.ts`, `src/auth/index.ts`, `src/k8s/auth.ts`, `src/k8s/session.ts`, `src/k8s/pods.ts`, `src/k8s/local-templates.ts`, `src/k8s/index.ts`, `src/cli.ts`, `src/mcp/spawner/handlers/index.ts`, `src/mcp/spawner/upgrade.ts`, `src/mcp/pods/index.ts`, `src/mcp/templates/index.ts`, `src/mcp/namespace.ts`, `src/server/helpers.ts`, `src/server/index.ts`, `src/server/proxy-common.ts`, `src/server/proxy-auth-common.ts`, `src/server/auth.ts`, `src/server/ws-proxy.ts`, `src/server/routes/proxy.ts`, `src/server/routes/proxy-auth.ts`, `src/server/routes/mcp.ts`, `src/server/routes/static.ts`, `src/server/routes/themes.ts`, `src/ui/index.ts`, `src/ui/utils.ts`, `src/ui/app.tsx`, `src/ui/error.template.html`, `src/ui/components/WorkspaceConsoleView.tsx`, `src/ui/components/Modals.tsx`, `scripts/run-antigravity-test.ts`.
*   **Modify (CI, Containers, Docs, ADRs, & k3d):** `.github/workflows/ci.yml`, `.github/workflows/docs.yml`, `.github/workflows/publish.yml`, `.github/workflows/gha-security.yml`, `Dockerfile`, `Dockerfile.agent`, `SECURITY.md`, `docs/deploy/sso-identity.md`, `docs/deploy/architecture.md`, `docs/deploy/configuration.md`, `docs/decisions/ADR-002-stateless-session-cookies.md`, `docs/decisions/ADR-003-peer-discovery-session-key.md`, `docs/decisions/ADR-011-ui-base-url-and-cookie-path-consistency.md`, `docs/decisions/ADR-016-session-cookie-custom-jsonpath-compatibility.md`, `docs/decisions/ADR-019-split-network-oidc-issuer-and-cookie-path-alignment.md`, `docs/decisions/ADR-023-refresh-token-lifecycle-and-rotation-safety.md`, `README.md`, `infra/k3d/manifests/keycloak/realm-configmap.yaml`, `infra/k3d/manifests/mcp/deployment.yaml`, `infra/k3d/manifests/mcp/clusterrole.yaml`, `infra/k3d/bootstrap.sh`.
*   **Modify (Tests & E2E):** `src/k8s/auth.test.ts`, `src/k8s/session.test.ts`, `src/k8s/local-templates.test.ts`, `src/server/helpers.test.ts`, `src/ui/utils.test.ts`, `src/server/index.test.ts`, `src/server/ws-e2e.test.ts`, `src/mcp/spawner/index.test.ts`, `src/mcp/pods.test.ts`, `src/mcp/templates.test.ts`, `scripts/test-e2e-auth.ts`, `scripts/test-e2e-ui.ts`, `scripts/test-e2e-upgrade.ts`, `scripts/test-e2e-workspace-limits-and-templates.ts`.
*   **Create:** `src/auth/cookies.test.ts`, `src/auth/jwt-parser.test.ts`, `src/mcp/namespace.test.ts`, `src/server/test-helpers.ts`, `src/server/auth.test.ts`, `src/server/proxy.test.ts`, `src/server/proxy-auth.test.ts`, `src/server/internal-session-key.test.ts`, `src/server/routes.test.ts`, `.github/dependabot.yml`, `scripts/e2e-helpers.ts`.

---

### Phase 1: Config Schemas, Cookie/TTL Utilities, Claim Extraction, & Core Verification

#### 1.1 `src/config/auth.ts` (Modify)
*   **Type / Scope:** Configuration Schema
*   **Proposed Changes:**
    *   Add `cookieSecure` (`env: "AUTH_COOKIE_SECURE"`, `cli: "--auth-cookie-secure"`, `defaultVal: "auto"`, `allowed: ["auto", "true", "false"]`); throw an `Error` if a non-empty value is outside `"auto" | "true" | "false"`.
    *   Narrow `tokenUrl` `env` to `"OAUTH_TOKEN_URL"` (used by Web UI config in `src/config/ui.ts`) and add `serverTokenUrl` (`env: ["OAUTH_SERVER_TOKEN_URL", "OAUTH_TOKEN_URL"]`) so server-side refresh reaches a cluster-internal OIDC token endpoint (e.g., Keycloak).
    *   Update `audience` getter to `getEnv(this.env) ?? getEnv("OAUTH_CLIENT_ID")` (preserving `SchemaItem<string | undefined>`).
    *   Update `sessionTtlSeconds` (`PROXY_SESSION_TTL`), `tokenCookieTtlSeconds` (`PROXY_TOKEN_COOKIE_TTL`), and `refreshCookieTtlSeconds` (`PROXY_REFRESH_COOKIE_TTL`) getters to log a LogTape warning and fall back to `this.defaultVal` whenever `Number(val)` fails `Number.isFinite(n) && n > 0`.
    *   Update TTL descriptions to document Issue `#33` upper-bound caps.

#### 1.2 `src/config/server.ts` (Modify)
*   **Type / Scope:** Configuration Schema
*   **Proposed Changes:**
    *   Add `internalPort` (`env: "INTERNAL_PORT"`, `cli: "--internal-port"`, `defaultVal: 3001`, numeric validation rejecting `NaN` / `<= 0` / `> 65535`).
    *   Export `type TrustProxyConfig = boolean | number | string | string[]` and `parseTrustProxy(raw?: string): TrustProxyConfig` (`undefined`/`""`/`"false"` → `false`; `"true"` → `true`; `/^\d+$/` → `Number(raw)`; comma-separated → trimmed non-empty `string[]`; otherwise string such as `"loopback"` or CIDR).
    *   Add `trustProxy` (`env: "TRUST_PROXY"`, `cli: "--trust-proxy"`, `defaultVal: "false"`, `allowed: "String"`, returning `parseTrustProxy(getEnv(this.env) ?? this.defaultVal)`). String `defaultVal: "false"` lets `src/cli.ts` accept `--trust-proxy <value>` arguments alongside `--internal-port <port>`.

#### 1.3 `src/config/k8s.ts` (Modify)
*   **Type / Scope:** Configuration Schema
*   **Proposed Changes:**
    *   Return `this.defaultVal` (`"nogoo9"`) when `NAMESPACE` and `DEFAULT_NAMESPACE` are unset so runtime fallback matches schema metadata and documentation.

#### 1.4 `src/auth/cookies.ts` (Modify)
*   **Type / Scope:** Auth Cookie Utilities
*   **Proposed Changes:**
    *   `computeTokenCookieTtl(jwtPayload)`: return `config.auth.tokenCookieTtlSeconds` if `typeof jwtPayload.exp !== "number" || !Number.isFinite(jwtPayload.exp)`; return `0` if `jwtPayload.exp - now <= 0`; otherwise return `Math.min(Math.floor(jwtPayload.exp - now), config.auth.tokenCookieTtlSeconds)`.
    *   `computeRefreshCookieTtl(refreshExpiresIn)`: return `config.auth.refreshCookieTtlSeconds` if `typeof refreshExpiresIn !== "number" || !Number.isFinite(refreshExpiresIn) || refreshExpiresIn <= 0` (handling Keycloak `offline_access` `0`); otherwise return `Math.min(Math.floor(refreshExpiresIn), config.auth.refreshCookieTtlSeconds)`.
    *   Export `resolveCookieSecure(request): boolean` self-contained inside `src/auth/cookies.ts` (with zero imports from `src/server/helpers.ts`): returns `false` when `config.auth.cookieSecure === "false"`, `true` when `"true"`, and under `"auto"` returns `true` if `Boolean(config.tls.cert)`, or `request?.protocol === "https"`, or `Boolean((request?.server as { initialConfig?: { trustProxy?: unknown } } | undefined)?.initialConfig?.trustProxy)` and the first trimmed lowercase comma-separated token of `request?.headers?.["x-forwarded-proto"]` equals `"https"`.
    *   Export `formatCookie(name: string, value: string, options: { path?: string; maxAge?: number; httpOnly?: boolean; sameSite?: "Lax" | "Strict" | "None"; expires?: string }, isSecure: boolean): string` and `formatClearCookie(name: string, path: string, isSecure: boolean): string` (`Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`).
    *   Export `appendSetCookie(reply, cookies: string | string[]): void`: read existing `reply.getHeader("set-cookie")` values, preserve distinct gateway and upstream workspace cookies, and deduplicate entries sharing both cookie `name` and `Path` attribute (keeping the newest header) to prevent `Set-Cookie` overwrites.

#### 1.5 `src/auth/jwt-parser.ts` & `src/auth/index.ts` (Modify)
*   **Type / Scope:** JWT Claim & Identity Utility / Module Barrel
*   **Proposed Changes:**
    *   Export `WORKSPACE_ID_REGEX = /^[a-zA-Z0-9_-]{1,63}$/`, `SESSION_CLAIMS_SYMBOL = Symbol.for("nogoo9.sessionClaims")`, and `interface CanonicalSessionClaims { sub: string; roles: string[]; scopes: string[] }`.
    *   Export `InvalidUserIdentityError` and `validateK8sLabelSub(sub: string): string` enforcing `1–63` characters matching `^([A-Za-z0-9]([A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?)$`.
    *   Update `extractUserIdentity`, `extractUserRoles`, and add `extractUserScopes`: check `(payload as any)?.[SESSION_CLAIMS_SYMBOL]` first; otherwise evaluate `jsonpath-plus` with `eval: false`, limiting the `$.scp` fallback strictly to the default `AUTH_SCOPE_JSONPATH` (`$.scope`) and the `$.roles` fallback strictly to the default `AUTH_ROLES_JSONPATH` (`$.realm_access.roles`). Invoke `validateK8sLabelSub()` inside `extractUserIdentity()` so invalid non-empty subjects throw `InvalidUserIdentityError`.
    *   Export `toDns1123Label(value: string, maxLength = 63): string`: lowercase, replace `[^a-z0-9-]+` with `"-"`, collapse repeated `"-"`, strip leading/trailing `"-"`, fall back to `"u"` if empty, and if length exceeds `maxLength`, truncate to `maxLength - 7`, strip trailing `"-"`, and append `` `-${sha256Hex(value).slice(0, 6)}` ``.
    *   Export `WORKSPACE_ID_REGEX`, `extractUserScopes`, `SESSION_CLAIMS_SYMBOL`, `type CanonicalSessionClaims`, `InvalidUserIdentityError`, `validateK8sLabelSub`, `toDns1123Label`, `resolveCookieSecure`, `formatCookie`, `formatClearCookie`, and `appendSetCookie` from `src/auth/index.ts`.

#### 1.6 `src/k8s/auth.ts` (Modify)
*   **Type / Scope:** Token Verification & Authorization Guards
*   **Proposed Changes:**
    *   Bind `verifyToken()` `alg` allowlists to configured key material: reject missing `alg` or `alg === "none"`; allow `"HS256"` only when `config.auth.secret` is set and neither `config.auth.publicKey` nor `config.auth.jwksUri` is configured; allow `"RS256"` and `"ES256"` only when `config.auth.publicKey` or `config.auth.jwksUri` is configured (preferring `config.auth.publicKey` over `config.auth.jwksUri` if both exist).
    *   In `fetchJwks()`: apply a `5,000 ms` `AbortSignal.timeout`, require `header.kid` to match `jwk.kid` when `header.kid` is present (allow a no-`kid` match only for a single-key JWKS matching key type), validate `jwk.kty` / `jwk.alg` / `jwk.crv` against `header.alg`, rate-limit unknown-`kid` refreshes with a `10,000 ms` cooldown, and export `_resetJwksCacheForTesting()`.
    *   Apply explicit claim verification rules across all three modes:
        *   When `JWT_VERIFICATION_REQUIRED=true`: require numeric `exp > now` (rejecting `exp <= now` including `exp === 0`), and validate `nbf` (if present, `now + 30 >= nbf`), `iss` (exact match when `config.auth.issuer` is non-empty), and `aud` (when resolved from `JWT_AUDIENCE`, `OAUTH_CLIENT_ID`, or verified origin).
        *   When using RFC 7662 introspection (`5,000 ms` timeout): require `data?.active === true` and validate `exp` (when present in introspection response or token), `nbf` (when present), `iss` (when configured), and `aud` (when resolved).
        *   When `JWT_VERIFICATION_REQUIRED=false`: validate `exp` (when present, rejecting `exp <= now` including `exp === 0`), `nbf` (when present), `iss` (when configured), and `aud` (when resolved).
    *   Update `hasRequiredRole()` to delegate role extraction to `extractUserRoles(jwtPayload, jsonPathExpr)` (enforcing `eval: false`, default-only `$.roles` fallback, and `[SESSION_CLAIMS_SYMBOL]`, while preserving the `extractAdminRole` bypass and `config.auth.defaultRole` fallback when extracted roles are empty).
    *   Update `extractAdminRole()` to split role strings with `/[\s,]+/` and read configured paths via `extractUserRoles()`; make `hasRequiredScope()` fail closed via `extractUserScopes()` (retaining the fourth parameter as `@deprecated _strict?: boolean`); re-throw `InvalidUserIdentityError` in `verifyAccessOrThrow()` (`catch` at line 638) and in both `catch` blocks of `isAdminUser()` (lines 719 and 726).

#### 1.7 Phase 1 Unit Tests — `src/auth/cookies.test.ts` (Create), `src/auth/jwt-parser.test.ts` (Create), `src/k8s/auth.test.ts` (Modify)
*   **Test Matrix:**
    *   `cookies.test.ts`: `computeTokenCookieTtl` (`min()` clamping, missing/non-finite `exp` fallback, `exp <= now` → `0`); `computeRefreshCookieTtl` (`min()` clamping, `refresh_expires_in` `undefined` / `0` / negative / `NaN` fallback); `resolveCookieSecure` (`"auto"`, `"true"`, `"false"`, `trustProxy` enabled vs. disabled on `request.server.initialConfig`); `formatCookie` / `formatClearCookie` / `appendSetCookie` deduplication and upstream cookie preservation; invalid `AUTH_COOKIE_SECURE` throwing and `NaN`/`<= 0` TTL config fallback warnings.
    *   `jwt-parser.test.ts`: dot and bracketed JSONPath extraction for `sub`/`roles`/`scopes`; default-only fallback gating; `InvalidUserIdentityError` on `@`, `|`, and `>63` characters; `toDns1123Label()` lowercase/underscore normalization, truncation + deterministic hash suffix, empty fallback `"u"`; `WORKSPACE_ID_REGEX` valid/invalid inputs.
    *   `auth.test.ts`: `HS256` vs asymmetric key-material binding (`config.auth.secret` vs. `config.auth.publicKey` / `jwksUri`) and `alg: "none"` rejection; 3-mode `exp === 0`, `nbf`, `iss`, `aud` validation; JWKS `kid`/`kty`/`crv` matching and `10,000 ms` refresh cooldown (`_resetJwksCacheForTesting()`); RFC 7662 `active !== true`; `hasRequiredRole()` custom/bracketed `AUTH_ROLES_JSONPATH` and `[SESSION_CLAIMS_SYMBOL]` coverage; fail-closed `hasRequiredScope`; `extractAdminRole` whitespace/comma splitting; `InvalidUserIdentityError` propagation in `verifyAccessOrThrow()` and `isAdminUser()`; `TRUST_PROXY` parsing and update fallback namespace assertions from `"default"` to `"nogoo9"`.

*   **Phase 1 Checkpoint:** Run `bun run typecheck` and `bun test src/auth/ src/k8s/auth.test.ts` (both commands must exit `0`).

---

### Phase 2: Session Signing & Key Discovery, K8s Pod/Template Security, Internal Listener, & CLI

#### 2.1 `src/k8s/session.ts` & `src/k8s/index.ts` (Modify)
*   **Type / Scope:** Session Signing, Reconstitution, Peer Discovery, & Module Barrel
*   **Proposed Changes:**
    *   Add `scopes: string[]` to `SessionPayload`.
    *   Update `createSessionCookie(jwtPayload, secret, ttlSeconds, subJsonPath = "$.sub", rolesJsonPath = "$.realm_access.roles", scopeJsonPath = "$.scope")`: extract `sub` (validated via `validateK8sLabelSub`), `roles`, and `scopes` through `src/auth/jwt-parser.ts`.
    *   Update `verifySessionCookie()`: compare HMAC-SHA256 digests with `crypto.timingSafeEqual` after length comparison, verify `typeof payload.exp === "number" && payload.exp > now`, verify `payload.sub` with `validateK8sLabelSub()`, and return `null` on legacy cookies where `payload.scopes` is not an array (`!Array.isArray(payload.scopes)`).
    *   Update `setJsonPathValue()` to parse dot and bracket segments while rejecting `__proto__`, `constructor`, and `prototype`; update `reconstructSessionPayload(sub, roles, scopes: string[] = [])` to attach non-enumerable `[SESSION_CLAIMS_SYMBOL]: { sub, roles, scopes }`.
    *   Export `type SessionKeySource = "env" | "secret" | "peer" | "memory" | null`, `getSessionKeySource(): SessionKeySource`, `resolveSessionSecretFromEnvOrStore(coreApi, namespace): Promise<string | null>`, `resolveSessionSecretWithPeers(coreApi, namespace, internalPort, onKeyReady?: () => Promise<void>): Promise<string>` (invoking `onKeyReady` both on leader key generation and on follower peer-key adoption so every replica serves `INTERNAL_PORT` across leader restarts), and keep `resolveSessionSecret(coreApi, namespace, port = config.server.internalPort): Promise<string>` calling both steps sequentially.
    *   Export `getActiveSiblingPodIps(coreApi, namespace)` using `15,000 ms` TTL caching and a `2,000 ms` miss-refresh cooldown, excluding all pods carrying `nogoo9/type=workspace` or `nogoo9/managed-by=nogoo9-spawner` in both peer discovery and the sibling IP allowlist.
    *   Re-export all new functions and types—including `_resetJwksCacheForTesting` from `src/k8s/auth.ts`—in `src/k8s/index.ts`.

#### 2.2 `src/k8s/pods.ts` & `src/k8s/local-templates.ts` (Modify)
*   **Type / Scope:** Kubernetes Pod Helpers & Template Loader
*   **Proposed Changes:**
    *   In `src/k8s/pods.ts`: export `assertNoReservedPodLabels(labels?: Record<string, unknown>)` rejecting key `"app"` or any `"nogoo9/*"` key (including `null` patch values), re-exporting via `src/k8s/index.ts`.
    *   Update `provisionServiceAccount(coreApi, ns, workspaceId, roleArn?: string, userSub?: string)`: make `roleArn` optional, omit `"eks.amazonaws.com/role-arn"` when `!roleArn`, and derive ``saName = toDns1123Label(`ws-sa-${workspaceId}`)``.
    *   In `src/k8s/local-templates.ts`: reject path separators and `..` in template filenames and enforce `path.relative` / `resolvedBaseDir + path.sep` directory containment in `readLocalTemplate()`.

#### 2.3 `src/server/helpers.ts`, `src/server/index.ts`, & `src/cli.ts` (Modify)
*   **Type / Scope:** Server Utilities, Fastify Server / Internal Listener, & CLI Entrypoint
*   **Proposed Changes:**
    *   `src/server/helpers.ts`:
        *   Update `getRequestHostAndProto(request)` to check `Boolean((request.server as { initialConfig?: { trustProxy?: unknown } } | undefined)?.initialConfig?.trustProxy)`; trust `x-forwarded-host` / `x-forwarded-proto` (taking the first trimmed comma-separated value) only when active, otherwise use `request.headers.host` and `request.protocol` (`ws`→`http`, `wss`→`https`).
        *   Extract `buildOAuthProtectedResourceMetadata(request, resourcePathSuffix: string)` for shared use by `src/server/index.ts` and `src/server/routes/mcp.ts`.
        *   In `getCorsHeaders()`, log a one-time LogTape warning and omit `Access-Control-Allow-Credentials` when `config.cors.origin === "*"` and `config.cors.credentials === true`.
        *   Enforce `path.relative` / `resolvedBaseDir + path.sep` directory containment in `readThemeCssFile()`.
        *   Replace `Math.random()` in `uuidv7()` with `crypto.randomBytes`.
    *   `src/server/index.ts`:
        *   Extend `createFastifyApp(options?: { cert?: string; key?: string; ca?: string; trustProxy?: TrustProxyConfig; skipSessionKeyResolution?: boolean })` to preserve TLS options, wire Fastify `trustProxy: options?.trustProxy ?? config.server.trustProxy` (`{ trustProxy: "loopback" }` in `handleWebRequest()`), key `@fastify/rate-limit` on `request.ip`, and pass `config.server.internalPort` instead of `3000` (at line 234) when `skipSessionKeyResolution` is not set.
        *   Remove `/internal/session-key` from `createFastifyApp()`, keep root `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/*` calling `buildOAuthProtectedResourceMetadata()`, and make `/docs/` traversal checks case-insensitive (`toLowerCase()`).
        *   Add `async createInternalApp(deps)` hosting only `GET /internal/session-key` and awaiting `@fastify/rate-limit` (`max: config.server.rateLimitMax, timeWindow: config.server.rateLimitWindow`): return `403` when `Forwarded`/`X-Forwarded-*`/`Via`/`X-Real-IP` headers exist, `X-Nogoo9-Internal` fails `crypto.timingSafeEqual` against the deployment namespace, or normalized `socket.remoteAddress` (stripping `::ffff:`) is absent from `getActiveSiblingPodIps()`; return `503` when `!getSessionKey()`, `coreApi === null`, or the Kubernetes pod query fails.
        *   In `startHttpServer()`, call `resolveSessionSecretFromEnvOrStore()` first; only if it returns `null`, call ``resolveSessionSecretWithPeers(..., async () => { globalInternalApp = await createInternalApp({ getK8sContext }); await globalInternalApp.listen({ port: config.server.internalPort, host: HOST }); })`` before calling `createFastifyApp({ ..., skipSessionKeyResolution: true })` and listening on `PORT`. Close both public and internal servers in `resetMcpServer()` and the `SIGTERM` handler.
    *   `src/cli.ts`: Print `INTERNAL_PORT` and `TRUST_PROXY` settings in the startup configuration log block (`--internal-port` and `--trust-proxy` auto-register from `serverSchema`).

#### 2.4 Phase 2 Unit Tests — `src/k8s/session.test.ts`, `src/k8s/local-templates.test.ts`, & `src/server/helpers.test.ts` (Modify)
*   **Test Matrix:**
    *   `session.test.ts`: `SessionPayload` `scopes` round-trip (`createSessionCookie` passing `scopeJsonPath`, `verifySessionCookie` rejecting cookies without `scopes`, `timingSafeEqual` digest checks, `InvalidUserIdentityError` on invalid `sub`), `reconstructSessionPayload(sub, roles, scopes)` `[SESSION_CLAIMS_SYMBOL]` fidelity across bracketed JSONPaths, prototype-pollution rejection (`__proto__`/`constructor`/`prototype`), `getSessionKeySource()` states, workspace-pod exclusion during leader/peer discovery, `onKeyReady` firing on both leader generation and follower peer adoption, `getActiveSiblingPodIps()` cache + cooldown behavior, and update fallback namespace assertions from `"default"` to `"nogoo9"`.
    *   `local-templates.test.ts`: sibling-prefix bypass (`/templates-evil/`) and `..` rejection in `readLocalTemplate()`.
    *   `helpers.test.ts`: `getRequestHostAndProto()` ignoring spoofed `X-Forwarded-*` when `trustProxy: false` vs. normalizing first comma hop when enabled, `getCorsHeaders()` omitting credentials with `CORS_ORIGIN=*`, `readThemeCssFile()` sibling-prefix traversal rejection, `uuidv7()` format/uniqueness.

*   **Phase 2 Checkpoint:** Run `bun run typecheck` and `bun test src/k8s/ src/server/helpers.test.ts` (both commands must exit `0`).

---

### Phase 3: MCP Tool Context Isolation & Reserved-Label Hardening

#### 3.1 `src/mcp/spawner/handlers/index.ts` & `src/mcp/spawner/upgrade.ts` (Modify)
*   **Type / Scope:** MCP Workspace Spawner Handlers & Upgrade Controller
*   **Proposed Changes:**
    *   In `resolveActiveJwt()`, read caller `jwtPayload` exclusively from `requestContextStore.getStore()?.jwtPayload` when `config.auth.enabled === true`, ignoring caller-supplied `args.jwtPayload`.
    *   Call `assertNoReservedPodLabels()` on caller-supplied `labels`, `spec?.labels`, and `topLevelOverrides?.labels` in `spawn_workspace`.
    *   Import `WORKSPACE_ID_REGEX` (`^[a-zA-Z0-9_-]{1,63}$`) from `~/auth/index.js` and validate `id` in `spawn_workspace`, `stop_workspace`, `get_workspace`, `upgrade_workspace`, `get_workspace_events`, and `run_agent_in_workspace` before any Kubernetes `labelSelector` interpolation.
    *   Validate `targetUserSub` (when provided in `spawnWorkspaceHandler`) via `validateK8sLabelSub(targetUserSub)`.
    *   Derive `podName` via `toDns1123Label()` in both `handlers/index.ts` and `upgrade.ts`, and replace `Math.random()` in `upgrade.ts` with `crypto.randomBytes`.
    *   Construct `mergedAnnotations` before ServiceAccount provisioning, read `const roleArn = mergedAnnotations[ANNOTATION_KEYS.IAM_ROLE_ARN]?.trim()`, and call `provisionServiceAccount(k8sContext.coreApi, ns, id, roleArn, userSub)` only when `!mergedSpec.serviceAccountName && Boolean(roleArn)` (fixing the fourth/fifth parameter positions).

#### 3.2 `src/mcp/pods/index.ts`, `src/mcp/templates/index.ts`, & `src/mcp/namespace.ts` (Modify)
*   **Type / Scope:** MCP Pod, Template, & Diagnostic Tools
*   **Proposed Changes:**
    *   Read `jwtPayload` exclusively from `requestContextStore.getStore()?.jwtPayload` whenever `config.auth.enabled === true` across every handler in `src/mcp/pods/index.ts`, `src/mcp/templates/index.ts`, and `src/mcp/namespace.ts`.
    *   Call `assertNoReservedPodLabels()` on caller-supplied `labels` in `create_pod`, `patch?.metadata?.labels` in `patch_pod`, and `topLevelOverrides?.labels` in `create_pod_from_template` (stamping `nogoo9/managed-by: "nogoo9-spawner"` and `nogoo9/user-sub` on pods created via `create_pod_from_template`, and propagating `extractUserIdentity()` errors including `InvalidUserIdentityError` when `config.auth.enabled === true` instead of falling back to `"guest"`).

#### 3.3 Phase 3 Unit Tests — `src/mcp/spawner/index.test.ts`, `src/mcp/pods.test.ts`, `src/mcp/templates.test.ts` (Modify), & `src/mcp/namespace.test.ts` (Create)
*   **Test Matrix:**
    *   Migrate all direct handler unit tests to wrap calls in `requestContextStore.run({ jwtPayload }, ...)` and update fallback namespace assertions from `"default"` to `"nogoo9"`.
    *   Verify `args.jwtPayload` forgery is ignored when `config.auth.enabled === true` across `spawner`, `pods`, `templates`, and the new `src/mcp/namespace.test.ts` (`current_namespace`, `check_permissions`, `get_capabilities`).
    *   Verify reserved `app` / `nogoo9/*` labels are rejected on `spawn_workspace` (`labels`, `spec.labels`, `topLevelOverrides.labels`), `create_pod`, `patch_pod` (including `null` removal patches), and `create_pod_from_template`; verify `create_pod_from_template` propagates `InvalidUserIdentityError` when `AUTH_ENABLED=true`; verify invalid `id` (including `run_agent_in_workspace`) and `targetUserSub` values are rejected; verify uppercase/underscore `userSub` produces a lowercase DNS-1123 Pod name and `provisionServiceAccount` is invoked with `roleArn` (4th param) and `userSub` (5th param) only when `ANNOTATION_KEYS.IAM_ROLE_ARN` is present.

*   **Phase 3 Checkpoint:** Run `bun run typecheck` and `bun test src/mcp/` (both commands must exit `0`).

---

### Phase 4: Unified Proxy Core, HTTP/WS Proxy, `_auth/*`, Logout, Routes, & Split Server Tests

#### 4.1 `src/server/proxy-common.ts` & `src/server/proxy-auth-common.ts` (Modify)
*   **Type / Scope:** Shared Proxy Authorization & Header-Scrubbing Module / Helper
*   **Proposed Changes:**
    *   Re-export `WORKSPACE_ID_REGEX` from `~/auth/index.js`.
    *   Export `normalizeSubpath(rawUrlPath: string, stripPrefix: string): { ok: true; subpath: string } | { ok: false; status: 400 | 403; error: string }`: reject `[\r\n\0]` or malformed percent-encoding (`URIError`) with `400`; reject un-decoded `..`, `%2e`/`%2f`/`%5c`, double-encoded `%252e`/`%252f`/`%255c`, or post-decode `..` segments with `403`; normalize via `path.posix.normalize` and preserve a single trailing `/` when present.
    *   Export `authorizeAndResolveWorkspaceProxy(input: { k8sContext; namespace; workspaceId; rawPath; method; jwtPayload; rawToken; usedSessionCookie; basePrefix; attemptRefresh?: () => Promise<ProxyRefreshAttemptResult | null> }): Promise<ProxyResolutionResult>`: validate `WORKSPACE_ID_REGEX`, normalize subpath, fetch active workspace Pod, enforce `auth-require-token="true"` (invoking `attemptRefresh` on HTTP when `!rawToken`, or rejecting WS upgrades with `401`), evaluate `AUTH_ADMIN_USERS`, ownership, visibility ACLs, and `nogoo9/api.<name>.path`/`.method` rules.
    *   Export `buildSanitizedUpstreamHeaders(input: { incomingHeaders; annotations; jwtPayload; rawToken; isAdmin? }): Record<string, string>`: strip `host`, `x-user-sub`, `x-user-roles`, `x-workspace-jwt`, `x-forwarded-user`, `x-forwarded-email`; remove `nocr_sess`, `nocr_refresh`, `nocr_token` from `cookie` (deleting `cookie` if empty); strip inbound `authorization` on session-only requests when `!rawToken`; inject verified headers and `authorization` per workspace mode.
    *   Delegate `buildUpstreamAuthHeaders()` in `src/server/proxy-auth-common.ts` to `buildSanitizedUpstreamHeaders()` and `extractUserIdentity()`.

#### 4.2 `src/server/auth.ts` (Modify)
*   **Type / Scope:** Auth Middleware & Token Refresh Hooks
*   **Proposed Changes:**
    *   Use `config.auth.serverTokenUrl` in `getTokenEndpoint()`.
    *   In global `preHandler`: validate `extractUserIdentity(jwtPayload, config.auth.subJsonPath)` explicitly right after `verifyToken()` or `performTokenRefresh()` (before `createSessionCookie()`, regardless of whether `sessKey` is set); on `InvalidUserIdentityError`, record `(request as any).invalidIdentityError = err`, clear `(request as any).jwtPayload = undefined`, and return without deleting `nocr_refresh`.
    *   At the top of `requireAuth`: check `(request as any).invalidIdentityError` before `if (!jwtPayload)` and return direct HTTP `403 Forbidden` via `sendErrorResponse` naming `AUTH_SUB_JSONPATH` and K8s label constraints (with zero OIDC redirect) so `/mcp`, `/permissions`, `/auth/set-refresh`, and `/route/:workspaceId/*` fail with `403` while `POST /logout` stays reachable; format `403` diagnostics using configured JSONPaths.
    *   Check `isAdminUser(jwtPayload)` in both `requireMcpAuth` and `requireRouteAuth`.
    *   Emit and clear all cookies (`nocr_sess`, `nocr_refresh`, `nocr_token`) via `appendSetCookie()`, `formatCookie()`, and `formatClearCookie()`, passing `config.auth.scopeJsonPath` to `createSessionCookie()` and `scopes` to `reconstructSessionPayload()`.
    *   Delegate workspace resolution, path normalization, `api.method` matching, and visibility checks in `proxyPreHandler` to `authorizeAndResolveWorkspaceProxy()`: on `auth-require-token="true"` with `usedSessionCookie && !rawToken`, attempt server-side `nocr_refresh`, mutate `request.jwtPayload`, `request.token`, `request.authError = null`, and `(request as any).sessionAuthenticated = false`, append `nocr_sess` + `nocr_refresh`, set `x-refreshed-token`, and re-run `requireRouteAuth` + visibility checks.
    *   Sanitize the `500` error body at `proxyPreHandler` catch block (lines 816–823) by logging via LogTape and returning `{ error: "Internal Server Error" }`.

#### 4.3 `src/server/routes/proxy.ts` & `src/server/ws-proxy.ts` (Modify)
*   **Type / Scope:** HTTP & WebSocket Workspace Reverse Proxies
*   **Proposed Changes:**
    *   In `src/server/routes/proxy.ts`: enforce rate limiting on `/route/:workspaceId` via ``preHandler: [api.rateLimit({ max: config.server.rateLimitMax, timeWindow: config.server.rateLimitWindow }), proxyPreHandler]``; call `buildSanitizedUpstreamHeaders()` inside `rewriteHeaders`; use `appendSetCookie()` + `formatCookie()` in `onResponse` (omitting `nocr_token` when `computeTokenCookieTtl() <= 0` and clearing if expired); remove unused `wsServerOptions` and `wsClientOptions`; replace the `frame-ancestors` regex with linear-time CSP directive parsing.
    *   In `src/server/ws-proxy.ts`: validate `request.url` and outbound/inbound headers against `\r`/`\n`; call `authorizeAndResolveWorkspaceProxy()` and `buildSanitizedUpstreamHeaders()` (unifying `WORKSPACE_ID_REGEX`, `normalizeSubpath()`, `nocr_sess` support, `AUTH_ADMIN_USERS`, `AUTH_ROLES_JSONPATH`, `api.method`, visibility ACLs, and header/cookie scrubbing); return `HTTP/1.1 401 Unauthorized` when `auth-require-token="true"` lacks a raw token; redact `Authorization`, `x-workspace-jwt`, and `Cookie` from INFO logs; return `401`/`403` HTTP status responses on rejection.

#### 4.4 `src/server/routes/proxy-auth.ts`, `src/server/routes/mcp.ts`, `src/server/routes/static.ts`, & `src/server/routes/themes.ts` (Modify)
*   **Type / Scope:** Workspace Auth, Session Lifecycle, & Static/Theme HTTP Routes
*   **Proposed Changes:**
    *   `src/server/routes/proxy-auth.ts`:
        *   `_auth/token`: read verified `request.jwtPayload` and extract claims via `extractUserRoles()` and `extractUserScopes()` (exposing `scopes` in `session`).
        *   `_auth/authorize`: validate `response_mode` (`"query"` | `"fragment"`, returning `400` otherwise), reject backslashes and ASCII control characters in `redirect_uri`, use `getRequestHostAndProto(request)` instead of raw `x-forwarded-proto`, enforce boundary-safe prefix matching (``url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)`` where ``prefix = `${basePrefix}/route/${workspaceId}` ``), and return `401` when raw `token` is missing.
        *   `POST /route/:workspaceId/_auth/refresh`: validate `WORKSPACE_ID_REGEX` (`400`), require `config.auth.enabled === true` (`400`), extract and decrypt `nocr_refresh` *first* (`401` if missing/corrupt), resolve the workspace Pod (`404` if missing) and verify `token-api` mode (`403` if disabled), run `performTokenRefresh()`, verify workspace visibility/ownership + `requireRouteAuth` on the refreshed identity (`403` without emitting rotated cookies on failure), pass `config.auth.scopeJsonPath` to `createSessionCookie()`, emit merged `Set-Cookie` headers (omitting or clearing `nocr_token` when `computeTokenCookieTtl(result.jwtPayload) <= 0`) + `x-refreshed-token` via `appendSetCookie()`/`formatCookie()`, and return generic `401` messages on refresh failure.
    *   `src/server/routes/mcp.ts`:
        *   Register `GET /.well-known/oauth-protected-resource` only when `getBasePrefix() !== ""`, calling `buildOAuthProtectedResourceMetadata()`.
        *   Migrate `setRefreshHandler` (`POST /auth/set-refresh` and `POST /mcp/auth/set-refresh`) from raw `reply.header("Set-Cookie", ...)` to `appendSetCookie(reply, formatCookie("nocr_refresh", encrypted, { path: "/", httpOnly: true, sameSite: "Lax", maxAge: refreshTtl }, resolveCookieSecure(request)))`.
        *   Return `405 Method Not Allowed` with `Allow: POST` on `GET /logout` and `GET /mcp/logout`; on `POST /logout` and `POST /mcp/logout`, query workspace pods only when `config.auth.enabled === true` and `request.jwtPayload` is authenticated, filtering with `nogoo9/user-sub=${userSub}` unless `isAdminUser(request.jwtPayload)` is `true` (catching `InvalidUserIdentityError` and treating `isAdmin` as `false`), and clear all cookies via `appendSetCookie()` and `formatClearCookie()`.
        *   Apply explicit route-level `config.rateLimit` options across `/mcp`, `/mcp/`, `/mcp/mcp`, `/logout`, `/mcp/logout`, `/auth/set-refresh`, `/mcp/auth/set-refresh`, `/permissions`, and `/mcp/permissions`; sanitize `permissionsHandler` `500` error output via LogTape + generic error body.
    *   `src/server/routes/static.ts` & `src/server/routes/themes.ts` (CodeQL `#5`, `#36`, `#46`): log caught errors via LogTape and return generic `"Internal Server Error"` `500` responses without stack or message exposure.

#### 4.5 Phase 4 Split Server & Proxy Tests — `src/server/test-helpers.ts` (Create), `src/server/{auth,proxy,proxy-auth,internal-session-key,routes}.test.ts` (Create), `src/server/{index,ws-e2e}.test.ts` (Modify)
*   **Test Matrix:**
    *   Create `src/server/test-helpers.ts` exposing `createFastifyApp()` + `app.inject()` fixtures without process-global `mock.module("fastify", ...)` so suites remain isolated and real `Set-Cookie` arrays are verified.
    *   Split `src/server/index.test.ts` (`3,418` lines) into domain-scoped suites while keeping startup/CORS/`/docs/`/`handleWebRequest`/`trustProxy` specs in `src/server/index.test.ts`:
        *   `auth.test.ts`: `AUTH_COOKIE_SECURE`, `OAUTH_SERVER_TOKEN_URL` precedence, `nocr_sess` + `nocr_refresh` cookie preservation, `auth-require-token` server-side `nocr_refresh` + `x-refreshed-token` + `sessionAuthenticated = false`, `InvalidUserIdentityError` `403` across `/mcp` and `/route/*` (without clearing `nocr_refresh` or triggering OIDC redirect), `AUTH_ADMIN_USERS` in `requireMcpAuth`/`requireRouteAuth`, legacy `nocr_sess` without `scopes` fallback.
        *   `proxy.test.ts`: `WORKSPACE_ID_REGEX`, normalized subpath & traversal rejection (`400`/`403`), header/cookie scrubbing (`x-user-*`, `x-workspace-jwt`, `authorization` on session-only, `nocr_*` cookies), `onResponse` `Max-Age === 0` `nocr_token` omission, proxy `429 Too Many Requests` rate limiting.
        *   `proxy-auth.test.ts`: `_auth/token` `scopes` output, `_auth/authorize` `400` on invalid `response_mode` / backslash / prefix confusion (`/route/ws1-evil`) and `401` on missing token, `_auth/refresh` cookie-first ordering, `scopeJsonPath` passed to `createSessionCookie()`, `nocr_token` omitted/cleared when `tokenTtl <= 0`, `403` on unauthorized refreshed user without emitting cookies.
        *   `internal-session-key.test.ts`: `/internal/session-key` returns `404` on `PORT` (`3000`); `INTERNAL_PORT` bound only when `resolveSessionSecretFromEnvOrStore()` returns `null` (and bound on followers too); rejects proxy headers (`403`), non-matching `X-Nogoo9-Internal` (`403`), workspace pod IPs (`403`), non-sibling IPs (`403`), empty session key (`503`), and null `coreApi` (`503`).
        *   `routes.test.ts`: RFC 9728 `/.well-known/oauth-protected-resource` root and prefixed routes, `POST /auth/set-refresh` preserving `nocr_sess` and setting `Secure`, `GET /logout` → `405`, `POST /logout` tenant-scoped cookie clearing, CodeQL `500` error sanitization across `static.ts`, `themes.ts`, `mcp.ts`, and `auth.ts`, `TRUST_PROXY` + `rateLimit` verification.
    *   Update `src/server/ws-e2e.test.ts`: `ws-proxy` parity (`nocr_sess`, `auth-require-token` `401`, `AUTH_ADMIN_USERS`, `AUTH_ROLES_JSONPATH`, `api.method`, path normalization, header/cookie scrubbing, CRLF rejection, log redaction).

*   **Phase 4 Checkpoint:** Run `bun run typecheck` and `bun test src/server/` (both commands must exit `0`).

---

### Phase 5: Standalone & Embedded Web UI

#### 5.1 `src/ui/index.ts` & `src/ui/utils.ts` (Modify)
*   **Type / Scope:** Embedded UI HTML Loader & Browser Utilities
*   **Proposed Changes:**
    *   In `src/ui/index.ts`: inject `rolesJsonPath` and `scopeJsonPath` alongside `subJsonPath` into `window.__NOCR_OAUTH_CONFIG__`; HTML-escape `config.ui.title` inside `<title>`; escape `<` as `\u003c` inside inline `<script>` JSON payloads.
    *   In `src/ui/utils.ts`:
        *   Rewrite `getValueByJsonPath()` to parse dot and bracket JSONPath segments using `Object.hasOwn` while rejecting `__proto__`, `constructor`, and `prototype`.
        *   Update `checkTemplateAccess()` to read `window.__NOCR_OAUTH_CONFIG__` dynamically (with an optional config-override parameter for testing), apply default-path fallbacks when `rolesJsonPath === "$.realm_access.roles"` (fallback `$.roles`) and `scopeJsonPath === "$.scope"` (fallback `$.scp`), and split string roles with `val.trim().split(/[\s,]+/).filter(Boolean)`.
        *   Update `isSafeRedirectUri()` to reject `\` and ASCII control characters (`[\x00-\x1f\x7f\\]`).

#### 5.2 `src/ui/app.tsx`, `src/ui/components/WorkspaceConsoleView.tsx`, `src/ui/components/Modals.tsx`, & `src/ui/error.template.html` (Modify)
*   **Type / Scope:** Web UI Components & Templates
*   **Proposed Changes:**
    *   `src/ui/app.tsx`:
        *   Generate and verify `nocr_oauth_state` in `sessionStorage` during PKCE login; on mismatch, abort exchange, clear `nocr_oauth_state` and `nocr_code_verifier`, remove OAuth query params from `window.history`, and display an error message.
        *   Select `data.access_token || data.id_token` on token exchange.
        *   When `data.refresh_token` is present, execute ``await fetch(`${basePath}/auth/set-refresh`, { method: "POST", credentials: "same-origin", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ refresh_token: data.refresh_token, refresh_expires_in: data.refresh_expires_in }) })`` before post-login navigation (logging a non-fatal warning if the POST fails).
        *   Implement ADR-017 `/?redirect_uri=...` capture on mount (`isSafeRedirectUri` check → `sessionStorage.nocr_post_login_redirect_uri`) and single-use consumption (`removeItem` + `window.location.replace`) once authenticated (including already-logged-in sessions).
        *   Coerce extracted `userSub` via `String(...)` in `getDisplayUser()`, and align namespace fallback in `refreshAll()` (line 438) to `|| "nogoo9"`.
        *   Remove `jwtPayload` from all `app.callServerTool` calls.
        *   Update `handleLogout()` to `await` a single `POST ${basePath}/logout` and clear `connectionError` (`""`), `isInitialized` (`false`), and OAuth `sessionStorage` keys, and add a `"Logout"` button on `"Connection Failed"` (`403` recovery).
    *   `src/ui/components/WorkspaceConsoleView.tsx`: remove `jwtPayload` from `get_workspace`, `get_workspace_events`, and `get_pod_logs` `callServerTool` calls.
    *   `src/ui/components/Modals.tsx` (`SystemInfoModal`): read subject and roles/scopes via `getValueByJsonPath()` using configured `window.__NOCR_OAUTH_CONFIG__` `subJsonPath`, `rolesJsonPath`, and `scopeJsonPath`.
    *   `src/ui/error.template.html`: use `.textContent` instead of `.innerHTML` when applying custom CSS themes.

#### 5.3 Phase 5 UI Tests — `src/ui/utils.test.ts` (Modify)
*   **Test Matrix:** Dot/bracket JSONPath reads, prototype-key rejection, `checkTemplateAccess()` dynamically reading `rolesJsonPath`/`scopeJsonPath`, default-path fallbacks (`$.roles` and `$.scp`), splitting space/comma role strings, `isSafeRedirectUri` checks (including backslash and control-character rejection).

*   **Phase 5 Checkpoint:** Run `bun run typecheck`, `bun run build`, `bun test src/ui/`, and `bun run test:e2e-ui` (all commands must exit `0`).

---

### Phase 6: CodeQL Script, OpenSSF CI/Container/Dependabot, & Docs/ADRs

#### 6.1 `scripts/run-antigravity-test.ts` (Modify)
*   **Type / Scope:** Agent E2E Script (CodeQL `#1`, `#7`, `#8`)
*   **Proposed Changes:**
    *   Remove `process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"`.
    *   Replace `execSync` shell strings with `execFileSync` argument arrays plus `containerName` validation (`^[a-zA-Z0-9_.-]+$`).
    *   Update invalid module import paths (`../src/mcp/pods.js` → `../src/mcp/pods/index.js`; `../src/mcp/spawner.js` → `../src/mcp/spawner/types.js`), align expected unauthenticated pod name `ws-anonymous-${WORKSPACE_ID}` → `ws-guest-${WORKSPACE_ID}`, and align `/nocr/mcp` endpoint paths.

#### 6.2 `.github/workflows/{ci,docs,publish,gha-security}.yml`, `Dockerfile`, `Dockerfile.agent`, `SECURITY.md` (Modify) & `.github/dependabot.yml` (Create)
*   **Type / Scope:** Supply-Chain & File-Based OpenSSF Scorecard Configuration
*   **Proposed Changes:**
    *   Set top-level `permissions: {}` in `.github/workflows/publish.yml` and `permissions: { contents: read }` in `.github/workflows/ci.yml` and `.github/workflows/docs.yml` (keeping explicit job-level permissions).
    *   Add `--frozen-lockfile` to `bun install` in `Dockerfile`, `.github/workflows/ci.yml`, `.github/workflows/docs.yml`, and `.github/workflows/publish.yml`.
    *   Pin `actionlint` `v1.7.7` (`actionlint_1.7.7_linux_amd64.tar.gz` verified against official `actionlint_1.7.7_checksums.txt`) and `zizmor` (`pipx install zizmor==1.5.2`) in `.github/workflows/gha-security.yml`; pin `mcp-publisher` `v1.0.0` (`v1.0.0` release tarball verified against `sha256sum`) in `.github/workflows/publish.yml`.
    *   Pin base images in `Dockerfile` (`oven/bun:1.2.15-alpine` and `node:20-alpine`) and `Dockerfile.agent` (`alpine:3.21`) to exact multi-arch `@sha256:` digests resolved via `docker buildx imagetools inspect` during Phase 6; in `Dockerfile.agent`, remove the remote `curl` download at line 10 and copy `scripts/mock-cli.sh` directly to `/usr/local/bin/antigravity` with `chmod +x`.
    *   Create `.github/dependabot.yml` (`version: 2`) with weekly update schedules for `npm`, `docker`, and `github-actions` on directory `"/"`.
    *   Update `SECURITY.md` supported versions (`0.18.x`) and GitHub Security Advisory reporting links.

#### 6.3 `docs/deploy/{sso-identity,architecture,configuration}.md`, `docs/decisions/ADR-{002,003,011,016,019,023}-*.md`, & `README.md` (Modify)
*   **Type / Scope:** Documentation & ADRs
*   **Proposed Changes:**
    *   Remove git merge conflict markers and fix stale peer-discovery port details in `docs/deploy/architecture.md`; update startup sequence diagram in `docs/deploy/configuration.md`.
    *   Replace `alice@company.com` and `INJECT_WORKSPACE_JWT` in `docs/deploy/sso-identity.md` with K8s-label-safe `sub` guidance (`403` behavior) and `AUTH_INJECT_WORKSPACE_JWT`; document Issue `#33` upper-bound TTLs, `AUTH_COOKIE_SECURE`, `TRUST_PROXY`, `INTERNAL_PORT`, `OAUTH_SERVER_TOKEN_URL`, and `POST`-only `/logout`.
    *   Update `ADR-002`, `ADR-003`, `ADR-011`, `ADR-016`, `ADR-019`, and `ADR-023` to record Issue `#33` TTL clamping, `INTERNAL_PORT` peer isolation, `nocr_sess` `scopes`, `AUTH_COOKIE_SECURE`/`TRUST_PROXY`, and `OAUTH_SERVER_TOKEN_URL` server precedence.
    *   Regenerate configuration tables in `README.md` and `docs/deploy/configuration.md` via `bun run update:permissions`.

*   **Phase 6 Checkpoint:** Run `bun run lint` (enforces `scripts/check-imports.ts`), run `bun run update:permissions` twice verifying idempotency (second run produces zero changes compared to the first), run `git diff --exit-code docs/deploy/rbac-permissions.md docs/deploy/workspace-customization.md docs/.vitepress/config.ts`, and run `bun run docs:build` (all commands must exit `0`).

---

### Phase 7: k3d Manifests & Consolidated E2E Verification Suite

#### 7.1 `infra/k3d/manifests/keycloak/realm-configmap.yaml`, `infra/k3d/manifests/mcp/deployment.yaml`, `infra/k3d/manifests/mcp/clusterrole.yaml`, & `infra/k3d/bootstrap.sh` (Modify)
*   **Type / Scope:** k3d Cluster Manifests & Bootstrap Script
*   **Proposed Changes:**
    *   In `infra/k3d/manifests/keycloak/realm-configmap.yaml`: move `mcp:read`, `mcp:write`, and `nogoo9:admin` out of `defaultClientScopes` into `optionalClientScopes` so `readuser` does not inherit write/admin scopes; add user `attributes` (`custom_user_id`, `profile_user_id`, `custom_roles`) and `oidc-usermodel-attribute-mapper` protocol mappers covering default `$.sub`, `upperuser` (`"Test_User_Alpha"` via `$.custom_user_id` for mixed-case/underscore DNS-1123 Pod naming), `nesteduser` (`$.profile.user_id` + `$.custom_roles`), and `badsubuser` (`"bad@user|id"` for `403` `InvalidUserIdentityError` verification).
    *   In `infra/k3d/manifests/mcp/deployment.yaml`: set `INTERNAL_PORT=3001` (`containerPort: 3001`, excluded from `service.yaml` and `ingress.yaml`).
    *   In `infra/k3d/manifests/mcp/clusterrole.yaml`: remove `"secrets"` from the ConfigMaps/Secrets RBAC rule so the default 3-replica deployment exercises zero-extra-RBAC `INTERNAL_PORT` peer discovery.
    *   In `infra/k3d/bootstrap.sh`: add `kubectl rollout status deployment/nogoo-mcp -n nogoo9 --timeout=120s` and fix printed MCP endpoint paths to `/nocr/mcp`.

#### 7.2 `scripts/e2e-helpers.ts` (Create) & `scripts/test-e2e-{auth,ui,upgrade,workspace-limits-and-templates}.ts` (Modify)
*   **Type / Scope:** Consolidated E2E Verification Suite
*   **Proposed Changes:**
    *   Create `scripts/e2e-helpers.ts` sharing per-user scoped Keycloak token acquisition (`fetchToken(username, password, scopes)`), JSON-RPC MCP tool calls, cookie-jar helpers, and `kubectl` pod/env helpers (`deployment/nogoo-mcp`), and adopt them across `test-e2e-auth.ts`, `test-e2e-upgrade.ts`, and `test-e2e-workspace-limits-and-templates.ts`.
    *   In `scripts/test-e2e-ui.ts`: add in-process Fastify assertions verifying `rolesJsonPath`/`scopeJsonPath` injection in `window.__NOCR_OAUTH_CONFIG__` and `<title>` HTML escaping.
    *   In `scripts/test-e2e-upgrade.ts`: migrate workspace setup (`lines 559–591`) from `create_pod` with `nogoo9/*` labels to `spawn_workspace`, and update Step 3 (`lines 262–275`) so `admin` spawns `ws-user-b-1` with `userSub: "readuser"`.
    *   In `scripts/test-e2e-auth.ts`:
        *   Migrate workspace provisioning from `create_pod` with `nogoo9/*` labels to `spawn_workspace`, and add a negative `create_pod` assertion confirming reserved `app` and `nogoo9/*` labels are rejected.
        *   Pass per-user scopes to `fetchToken()` (`"openid mcp:read"` for `readuser`, `"openid mcp:read mcp:write"` for `writeuser`, `"openid mcp:read mcp:write nogoo9:admin"` for `admin`) and test JWKS/RS256, HS256, RFC 7662 token introspection, BFF cookie session + `nocr_refresh` rotation (`AUTH_COOKIE_SECURE`, Issue `#33` TTL clamping, `OAUTH_SERVER_TOKEN_URL`), and `AUTH_ENABLED=false`.
        *   Verify JWT user-field variants (`$.sub`, `$.custom_user_id` uppercase/underscore DNS-1123 naming, `$.profile.user_id` + `$.custom_roles`, `badsubuser` → `403`, bracketed JSONPath) via `kubectl set env deployment/nogoo-mcp` + `kubectl rollout status deployment/nogoo-mcp` inside a `try/finally` restore block.
        *   Verify UI PKCE + `/auth/set-refresh` contract, forged `args.jwtPayload` rejection, `ws-proxy` + HTTP header/cookie scrubbing, `POST /logout` + `GET /logout` → `405`, and no-`secrets`-RBAC 3-replica `INTERNAL_PORT` peer discovery (deleting any `nogoo9-session-key` Secret, confirming `ClusterRole` lacks `secrets`, restarting 3 replicas, verifying cross-replica `nocr_sess` acceptance, probing port `3001` from a spawned workspace Pod for `403`, and probing `/nocr/internal/session-key` via Ingress for `404`).

*   **Phase 7 Checkpoint:** Run `bun run typecheck`, `bun run lint`, `bun test src/**/*.test.ts src/*.test.ts`, plus full k3d cluster E2E verification below (all commands must exit `0`).

---

### Verification Plan

*   **Compilation & Build:** Run `bun run typecheck` and `bun run build` (must exit `0` with zero TypeScript or UI/server bundle errors).
*   **Unit & Integration Tests:** Run `bun test src/**/*.test.ts src/*.test.ts` (must exit `0` with zero test failures and zero skipped security assertions).
*   **Linting, Import Rules, & Generated Docs:** Run `bun run lint` (runs Biome and `scripts/check-imports.ts`, enforcing `~/` aliases and `.js` extensions across all new test files), run `bun run update:permissions` twice verifying idempotency, run `git diff --exit-code docs/deploy/rbac-permissions.md docs/deploy/workspace-customization.md docs/.vitepress/config.ts`, and run `bun run docs:build` (all commands must exit `0`).
*   **Local UI Bundle Runtime Check:** Run `bun run test:e2e-ui` (verifies `/ui`, `/ui/error.html`, `/api/themes`, injected JSONPath config, `<title>` escaping, and bundled JS execution; must exit `0`).
*   **3-Replica k3d Cluster E2E (All Auth Configurations & No-`secrets`-RBAC `INTERNAL_PORT`):** With a running Docker daemon and `k3d` cluster runtime, deploy the updated image and manifests via `infra/k3d/bootstrap.sh`, then run `bun run scripts/test-e2e-auth.ts` (covering the Phase 7.2 auth and 3-replica `INTERNAL_PORT` matrix), `bun run scripts/test-e2e-upgrade.ts`, and `bun run scripts/test-e2e-workspace-limits-and-templates.ts` against `http://localhost:8080/nocr` (all commands must exit `0`).

---

*Drafted with EGM*