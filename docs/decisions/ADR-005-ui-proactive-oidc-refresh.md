# ADR-005: Session Cookie Coverage for All Endpoints

## Status
Accepted

## Date
2026-05-28

## Context
When `AUTH_ENABLED=true`, the embedded UI obtains an OIDC access token via the PKCE authorization code flow. This token is stored in `localStorage` and sent as a `Bearer` token on MCP calls and as the initial `?token=` parameter when opening workspace routes.

**Problem**: Short-lived access tokens (e.g. Keycloak's 5-minute default) expire while the user is actively using the dashboard. This causes:
- MCP tool calls to return 401
- New workspace route navigations to fail
- The UI to redirect back to the OIDC login page mid-session

The stateless session cookie (ADR-002) needs to cover all endpoints — not just proxy workspace routes — so that direct MCP API calls survive token expiry.

## Decision
Scope the `nocr_sess` session cookie to `Path=${basePrefix}/` (`/` when `BASE_URL` is empty), with `; Secure` controlled by `AUTH_COOKIE_SECURE` (`auto` | `true` | `false`). The server's `preHandler` checks `nocr_sess` immediately when no `Bearer`, `?token=`, or `nocr_token` credential is provided (and as fallback on expired `nocr_token`), minting `nocr_sess` on any successful JWT verification.

### How it works
1. User authenticates via OIDC → UI sends `Bearer` token → server verifies JWT
2. On successful JWT verification, the server mints `nocr_sess` with `Path=${basePrefix}/` and `HttpOnly`
3. On subsequent requests, if no `Bearer`, `?token=`, or `nocr_token` credential is present, the server checks `nocr_sess`
4. Valid session cookie → claims extracted → request proceeds without OIDC round-trip
5. Cookie uses sliding window (default 30 min, configurable via `PROXY_SESSION_TTL`)

### Security properties
- **HttpOnly**: Cookie is invisible to JavaScript — immune to XSS token theft
- **No sensitive tokens in `localStorage`**: Only the short-lived access token (and optional `id_token`) remain in `localStorage`. When a refresh token is issued by the IdP, the UI forwards it to `POST ${basePath}/auth/set-refresh` so it is encrypted with AES-256-GCM and stored strictly inside the HttpOnly `nocr_refresh` cookie (never in `localStorage`).
- **SameSite=Lax**: Protects against CSRF on state-changing requests
- **HMAC-signed**: Cannot be forged without the server's signing key

## Alternatives Considered

### A. Client-side `refresh_token` in localStorage
- Uses the OIDC `refresh_token` grant to silently refresh the access token before expiry
- **Security risk**: `localStorage` is XSS-accessible; refresh tokens are long-lived credentials that allow minting unlimited access tokens
- **OWASP/RFC guidance**: OAuth 2.0 for Browser-Based Apps explicitly warns against storing refresh tokens in `localStorage`
- Rejected: The HttpOnly `nocr_sess` cookie achieves the same goal without storing any sensitive credential in JavaScript-accessible storage

### B. Hidden iframe with `prompt=none`
- Pros: Doesn't require refresh_token; uses existing SSO session cookie
- Cons: Requires IDP to support `prompt=none`; doesn't work if third-party cookies are blocked (Safari, Firefox strict mode); complex error handling
- Rejected: Unreliable across browsers

### C. Server-side refresh (proxy holds refresh_token)
- Pros: Fully transparent to the UI
- Cons: Originally rejected due to concerns over server state and security risk of key reuse.
- **Update (ADR-013)**: Subsequently adopted via an encrypted client-side cookie (`nocr_refresh`). Encrypting the refresh token with AES-256-GCM using a key derived via HKDF-SHA256 from the session secret avoids server-side state (keeping the gateway stateless) and prevents JavaScript access, satisfying both security and stateless requirements.

### D. Redirect on 401 (reactive)
- Pros: No timer; simple
- Cons: Disruptive — user is redirected mid-session; in-flight operations lost
- Rejected: Poor user experience

## Consequences
- All authenticated gateway and proxy endpoints (`/mcp`, `/permissions`, `/route/*`, `/auth/set-refresh`) accept `nocr_sess` (except `nogoo9/auth-require-token="true"` workspaces, which require a raw JWT or valid `nocr_refresh`); theme routes (`/api/themes*`) are public/unauthenticated
- Refresh tokens are never kept in `localStorage` — when present, they are stored strictly inside the AES-256-GCM encrypted HttpOnly `nocr_refresh` cookie (`POST ${basePath}/auth/set-refresh`, see [ADR-013](./ADR-013-workspace-app-authorization.md) and [ADR-023](./ADR-023-refresh-token-lifecycle-and-rotation-safety.md))
- Session lifetime is controlled server-side (sliding window via `PROXY_SESSION_TTL`, `Path=${basePrefix}/`)
- The cookie is automatically sent by the browser on all same-origin requests under `${basePrefix}/`
- UI token expiry is monitored cleanly by `useOidcAuth` (`src/ui/hooks/useOidcAuth.ts`, 10s interval for warning/auto-relogin) and rotated tokens received via `x-refreshed-token` are synced in `src/ui/fallback.ts`
