# Auth & Security Model

`nogoo9` implements identity-aware authorization, stateless session & refresh cookies, singleflight refresh deduplication, strict Kubernetes identity validation, template access control annotations, and fine-grained RBAC to enforce multi-tenant isolation across MCP, HTTP, and WebSocket boundaries ([ADR-031](../decisions/ADR-031-fail-closed-identity-validation-and-pod-guardrails.md), [ADR-032](../decisions/ADR-032-unified-proxy-trust-boundary-and-session-isolation.md)).

---

## 🔒 Session & Cookie Security Architecture

```mermaid
graph TD
    Client["Client / Browser"] -->|HTTPS / HTTP Request| Server["Public Fastify Gateway"]
    Server -->|Resolve Secure via TRUST_PROXY & AUTH_COOKIE_SECURE| CookieEngine["Auth Hook & Cookie Utils (src/server/auth.ts, src/auth/cookies.ts)"]
    CookieEngine -->|HMAC-SHA256 Timing-Safe Verify| SessCookie["nocr_sess (Path=${basePrefix}/, Sliding Window)"]
    CookieEngine -->|Singleflight SHA-256 Coalesce| RefCookie["nocr_refresh (AES-256-GCM Encrypted, Path=${basePrefix}/)"]
    CookieEngine -->|Path-Scoped Token| TokCookie["nocr_token (Path=${basePrefix}/route/<id>/, Min-Clamped TTL)"]
    RefCookie -->|OIDC Token Exchange (OAUTH_SERVER_TOKEN_URL)| IdP["OIDC Identity Provider"]
    IdP -->|Rotated Refresh & Access Token| CookieEngine
    CookieEngine -->|appendSetCookie + x-refreshed-token| Client
```

---

## 🔑 Key Security Components

### 1. RFC 9728 Protected Resource Discovery
- Unauthenticated requests to protected endpoints return `HTTP 401 Unauthorized` with standard RFC 9728 challenge headers (`Authorization` excluded from `Set-Cookie` side effects):
  ```http
  WWW-Authenticate: Bearer resource_metadata="http://localhost:8080/nocr/.well-known/oauth-protected-resource"
  Link: <http://localhost:8080/nocr/.well-known/oauth-protected-resource>; rel="oauth-protected-resource"
  ```
- Metadata is served by `buildOAuthProtectedResourceMetadata()` (`src/server/helpers.ts`) at `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/*` (`src/server/index.ts`), and prefixed `${basePrefix}/.well-known/oauth-protected-resource` (`src/server/routes/mcp.ts`).

### 2. Cookie Cryptography & Hardened Attributes
- **`nocr_sess`**: **HMAC-SHA256 signed** base64url JSON payload `{ sub, roles, scopes, iat, exp }`, verified via `crypto.timingSafeEqual()` in `src/k8s/session.ts` (`Path=${basePrefix}/`, `HttpOnly`, `SameSite=Lax`, sliding `Max-Age=PROXY_SESSION_TTL`, default `1800`s). Legacy cookies without an array `scopes` field return `null`. Reconstituted payloads attach non-enumerable `[SESSION_CLAIMS_SYMBOL]` (`Symbol.for("nogoo9.sessionClaims")`, `src/auth/jwt-parser.ts`) while populating configured JSONPaths (`__proto__`/`constructor`/`prototype` blocked).
- **`nocr_refresh`**: **AES-256-GCM encrypted** (`iv.ciphertext.authTag`, key derived via `HMAC-SHA256(secret, "nocr_refresh_encryption")`), `Path=${basePrefix}/`, `HttpOnly`, `SameSite=Lax`, `Max-Age = min(refresh_expires_in, PROXY_REFRESH_COOKIE_TTL)` (default cap `604800`s, ADR-023 / Issue #33).
- **`nocr_token`**: Raw JWT scoped strictly to `Path=${basePrefix}/route/${workspaceId}/`, `HttpOnly`, `SameSite=Lax`, `Max-Age = min(exp - now, PROXY_TOKEN_COOKIE_TTL)` (default cap `86400`s); omitted or cleared if `<= 0`.
- **`AUTH_COOKIE_SECURE` & `TRUST_PROXY`**: `AUTH_COOKIE_SECURE` (`auto` | `true` | `false`, default `auto`) sets `; Secure` dynamically based on TLS cert presence or verified HTTPS requests honoring `TRUST_PROXY` (Fastify `trustProxy` + `net.BlockList` CIDR checks for WebSockets).
- **Safe Cookie Merging & Anti-Tossing**: All cookies are emitted via `appendSetCookie()` (`src/auth/cookies.ts`) without overwriting prior headers, and the HTTP proxy strips upstream `Set-Cookie` headers targeting `nocr_token`, `nocr_sess`, or `nocr_refresh` (`src/server/routes/proxy.ts`).

### 3. Singleflight Token Refresh Deduplication ([`src/server/auth-singleflight.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/auth-singleflight.ts))
- Concurrent refresh requests sharing the same **SHA-256 hex digest** of the decrypted refresh token coalesce into a single IdP round-trip (`deduplicateRefreshCall`), backed by a `5,000 ms` post-settlement grace cache (`RECENT_REFRESH_GRACE_MS`) so rotated tokens are never burned by parallel asset loads.
- `validateTokenAudience()` executes **per caller** outside the shared promise, and `nocr_refresh` is cleared **only** on definitive IdP rejection (`OidcRefreshError.isDefinitiveRejection`: HTTP `400`/`401` or `invalid_grant`/`invalid_token`), never on transient `5xx`/network errors.

### 4. JWT, Identity, & Fail-Closed RBAC Isolation ([`src/k8s/auth.ts`](https://github.com/nogoo9/no-crd/blob/main/src/k8s/auth.ts), [`src/auth/jwt-parser.ts`](https://github.com/nogoo9/no-crd/blob/main/src/auth/jwt-parser.ts))
- **Key-Material-Bound JWT Verification**: Rejects `alg: "none"` and unknown algorithms; allows `HS256` only when `JWT_SECRET` is configured with no asymmetric JWKS/PEM key; enforces `exp > now`, `nbf`, configured `iss`, per-caller `aud`, JWKS `kid`/`kty`/`alg`/`crv` metadata, and exact RFC 7662 `data?.active === true`.
- **Kubernetes Label-Safe Subject Validation**: Extracted `AUTH_SUB_JSONPATH` identities must satisfy `K8S_LABEL_VALUE_REGEX` (`^[A-Za-z0-9]([A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$`); invalid subjects throw `InvalidUserIdentityError` (mapped to HTTP `403`, never a browser `401` redirect loop), while Pod and ServiceAccount names are normalized via `toDns1123Label()`.
- **Fail-Closed Scopes & Roles**: `hasRequiredScope()` returns `false` when required scopes are non-empty and missing (`AUTH_REQUIRED_READ_SCOPE` default `nogoo9:read`, write `nogoo9:write`, admin `nogoo9:admin`). Write satisfies read; admin satisfies read/write/admin when `strict = false`. Admins require both admin role and admin scope, or membership in `AUTH_ADMIN_USERS`. Custom JSONPaths (`eval: false` via `jsonpath-plus`) never fall back silently to `$.roles` / `$.scp`.
- **CSRF-Safe Logout & MCP Context Isolation**: `${basePrefix}/logout` requires `POST` (`GET` returns `405 Method Not Allowed`), and `POST ${basePrefix}/auth/set-refresh` stores initial refresh tokens cleanly. All MCP tools obtain caller identity via `resolveActiveJwt()` (`src/mcp/shared.ts`), which **strictly ignores caller-supplied `args.jwtPayload`** when `AUTH_ENABLED=true`.

### 5. Quotas, Managed-Only Safety, & Pod/Template Guardrails
- **Non-Admin Concurrency Quotas ([`src/config/auth.ts`](https://github.com/nogoo9/no-crd/blob/main/src/config/auth.ts), ADR-026)**: Limits active concurrent workspaces per non-admin user (`MAX_WORKSPACES_PER_USER`), serialized via `withUserSpawnLock`.
- **Template Authorization ([`src/k8s/auth.ts`](https://github.com/nogoo9/no-crd/blob/main/src/k8s/auth.ts), ADR-027)**: `verifyTemplateAccessOrThrow()` enforces `nogoo9/allowed-roles` AND `nogoo9/allowed-scopes` (`strict = true`) on `spawn_workspace`, `upgrade_workspace`, and `create_pod_from_template`.
- **Managed-Only & Workload Guardrails (ADR-008, ADR-031)**: `MANAGED_ONLY=true` restricts pod tools to `nogoo9/managed-by=nogoo9-spawner` even for admins, while `create_pod`, `patch_pod`, `spawn_workspace`, and template tools reject caller-supplied `app` / `nogoo9/*` labels, reserved `nogoo9/*` annotations, and non-admin privileged container/host specs.
