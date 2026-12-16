# ADR-032: Unified HTTP/WebSocket Proxy Kernel, Trust-Boundary Scrubbing, and Session Isolation

**Status**: Accepted  
**Date**: 2026-12-16  
**Authors**: Architecture Review  
**Supersedes / Amends**: [ADR-003](./ADR-003-peer-discovery-session-key.md), [ADR-005](./ADR-005-ui-proactive-oidc-refresh.md), [ADR-011](./ADR-011-ui-base-url-and-cookie-path-consistency.md), [ADR-012](./ADR-012-per-session-mcp-server-factory.md), [ADR-013](./ADR-013-workspace-app-authorization.md), [ADR-017](./ADR-017-unauthenticated-workspace-redirection-recovery.md), [ADR-021](./ADR-021-workspace-api-annotations-and-visibility-controls.md), [ADR-022](./ADR-022-session-key-health-readiness.md)

## Context

As workspace routing expanded across HTTP reverse proxying, WebSocket tunneling (`ws-proxy.ts`), `/_auth/*` workspace endpoints, MCP sessions, and peer discovery, duplicating authorization and header handling across adapters risked drift between HTTP, WebSocket, and auth sub-routes. Furthermore, proxy trust boundaries, cookie `Secure` flags, session IDs, and internal cluster endpoints required defense-in-depth hardening.

## Decision

We consolidate proxy enforcement into a single shared kernel and isolate cluster/session boundaries:

1. **Unified HTTP/WebSocket/`_auth/*` Proxy Policy Kernel (`src/server/proxy-common.ts`)**:
   - Centralize workspace ID validation (`WORKSPACE_ID_REGEX`), multi-pass URL decode & path-traversal rejection (`normalizeSubpath`), active pod selection (`selectActiveWorkspacePod`), longest-prefix `nogoo9/api.<name>.*` routing and method matching (`WS`/`WEBSOCKET` support + `405` with `Allow`), ownership/visibility checks (`private`, `internal`, `admin`, `scope:<x>`, `role:<x>`, `<sub-list>`), and `nogoo9/auth-require-token` gating inside `authorizeAndResolveWorkspaceProxy()`.
   - Force `isWorkspaceAuthRoute: true` (`private` owner-only visibility, `skipApiMatching: true`) on `/_auth/token`, `/_auth/authorize`, and non-`no-auth` `/_auth/refresh` regardless of custom `nogoo9/api.*` annotations.
   - Authorize ownership/visibility **before** invoking IdP refresh on `_auth/refresh`, return `503` without clearing `nocr_refresh` on transient IdP outages, and preserve rotated `Set-Cookie` headers if post-refresh checks return `403`.
2. **Inbound & Upstream Header/Cookie Scrubbing (`src/server/proxy-common.ts`, `src/server/routes/proxy.ts`, `src/server/ws-proxy.ts`)**:
   - `buildSanitizedUpstreamHeaders()` unconditionally strips caller-supplied `host`, `authorization`, `x-user-sub`, `x-user-roles`, `x-workspace-jwt`, `x-forwarded-user`, `x-forwarded-email`, and gateway cookies (`nocr_sess`, `nocr_refresh`, `nocr_token`) before re-injecting verified identity headers for non-`no-auth` workspaces.
   - HTTP proxy response hooks strip upstream `Set-Cookie` headers targeting `nocr_token`, `nocr_sess`, or `nocr_refresh` (preventing upstream cookie tossing) and merge cookies safely via `appendSetCookie()`.
3. **Explicit Proxy Trust, Cookie Security, `POST /logout`, and MCP Session Binding (`src/auth/cookies.ts`, `src/server/helpers.ts`, `src/server/routes/mcp.ts`, `src/server/index.ts`)**:
   - Add `TRUST_PROXY` (default `false`; CIDR/IP allowlist verified via `net.BlockList` for WebSockets and Fastify trustProxy) and `AUTH_COOKIE_SECURE` (`auto` | `true` | `false`, default `auto`) for `Secure` cookie attributes and OIDC host/protocol resolution.
   - Restrict `${basePrefix}/logout` to `POST` (`GET` returns `405`, `Allow: POST`) to prevent CSRF logout via `<img>` tags or prefetch links.
   - Bind `McpSessionManager` sessions to caller `ownerSub` (`403` on cross-user `mcp-session-id` reuse, max 1000 sessions, 30m idle TTL).
4. **Dedicated `INTERNAL_PORT` Peer-Discovery Listener (`src/server/index.ts`, `src/k8s/session.ts`)**:
   - Remove `/internal/session-key` from the public HTTP server (`PORT`) and host it exclusively on `createInternalApp()` listening on `HOST:INTERNAL_PORT` (default `3001`, rejected at boot if equal to `PORT`), started via `onKeyReady` only when env vars and K8s Secrets do not resolve the session key.
   - Protect `GET /internal/session-key` with proxy-header rejection (`403` on `forwarded`/`via`/`x-real-ip`/`x-forwarded-*`), constant-time `X-Nogoo9-Internal` namespace header verification (`403`), and an active sibling-pod IP allowlist (`403`, excluding workspace pods).
   - Enable `0`-Secrets-RBAC deployments without exposing session keys over ingress or public cluster Services.

## Consequences

- **Positive**: HTTP, WebSocket, and `/_auth/*` share identical path, visibility, header-scrubbing, and refresh-safety invariants; sibling peer discovery stays off public ingress ports and Services; MCP sessions cannot be hijacked across users by guessing or leaking a session ID.
- **Negative / Operational**: Reverse-proxy deployments offloading TLS must explicitly configure `TRUST_PROXY` (e.g., `true` or proxy CIDR) so `AUTH_COOKIE_SECURE=auto` and redirect URL construction recognize `x-forwarded-proto`/`x-forwarded-host`. Custom HTTP/WS callers using `/logout` must issue `POST` requests.
