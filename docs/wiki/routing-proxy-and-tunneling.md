# Routing Proxy & Dynamic Tunneling

The `nogoo9` routing proxy ([`src/server/proxy-common.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/proxy-common.ts), [`src/server/routes/proxy.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/routes/proxy.ts), [`src/server/routes/proxy-auth.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/routes/proxy-auth.ts), and [`src/server/ws-proxy.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/ws-proxy.ts)) provides unified HTTP, workspace-auth (`/_auth/*`), and binary WebSocket reverse-proxying directly to pod IPs ([ADR-032](../decisions/ADR-032-unified-proxy-trust-boundary-and-session-isolation.md)).

---

## 🔀 Unified HTTP & WebSocket Proxy Flow

```mermaid
sequenceDiagram
    autonumber
    actor Client as Browser / Client Application
    participant Proxy as HTTP / WS Proxy (proxy.ts / ws-proxy.ts)
    participant Kernel as Shared Policy Kernel (proxy-common.ts)
    participant Auth as Auth & Refresh (src/server/auth.ts)
    participant Pod as Active Workspace Pod (selectActiveWorkspacePod)

    Client->>Proxy: Request /route/:workspaceId/...
    Proxy->>Kernel: authorizeAndResolveWorkspaceProxy()
    Kernel->>Kernel: Validate WORKSPACE_ID_REGEX & normalizeSubpath (block .. / %2e / %2f)
    Kernel->>Kernel: Enforce auth / ownership / api.<name>.visibility + method ACLs
    alt auth-require-token="true" with session-only cookie
        Kernel->>Auth: attemptRefresh() using nocr_refresh
        Auth-->>Kernel: Updated JWT, nocr_sess, nocr_refresh (or 401)
    end
    Kernel-->>Proxy: Target Pod IP, Port, Matched API & Target Subpath
    Proxy->>Kernel: buildSanitizedUpstreamHeaders() (scrub forged headers & nocr_* cookies)
    Proxy->>Pod: Forward HTTP or Detached TCP Upgrade + Verified Headers
    Pod-->>Proxy: Response / 101 Switching Protocols
    Proxy-->>Client: Strip upstream Set-Cookie nocr_* + appendSetCookie() + frame-ancestors CSP
```

---

## 🏷️ Workspace Auth Modes & Annotations

Workspaces configure routing behavior via annotations (`src/config/annotations.ts`):

- **`nogoo9/workspace-auth-mode`** *(comma-separated list of modes)*:
  - `inject-headers`: Injects verified identity headers into upstream pod requests (enabled **by default** whenever `AUTH_ENABLED=true`, unless `no-auth` is set; `AUTH_INJECT_WORKSPACE_JWT` controls `x-workspace-jwt`, default `true`).
  - `token-api`: Exposes path-scoped workspace SPA endpoints (`GET /_auth/token`, `GET /_auth/authorize`, `POST /_auth/refresh`).
  - `no-auth`: Bypasses auth/ownership checks for public workspaces and strictly suppresses all identity/credential header injection.
- **`nogoo9/auth-require-token`** (`"true"` | `"false"`): Requires a real OIDC JWT on proxy/WebSocket requests; session-only requests (`nocr_sess`) automatically attempt `nocr_refresh` renewal and otherwise return `401` (or browser redirect to `${basePrefix}/?redirect_uri=...` for HTML navigation).
- **`nogoo9/api.<name>.(port|path|desc|method|refresh|visibility)`**: Longest-prefix API matching supporting `private` (default), `internal`, `admin`, `scope:<exact>`, `role:<exact>`, and user-subject allowlists (`stats`, `last_activity`, and `last-activity` default to `admin`; method mismatches return `405` with `Allow`; `WS`/`WEBSOCKET` match upgrades). `SUBFOLDER` preserves upstream subpath prefixes during routing.

### Header Scrubbing & Workspace `_auth/*` Safety
- **Unconditional Inbound Scrubbing (`buildSanitizedUpstreamHeaders`)**: Strips incoming `host`, `authorization`, `x-user-sub`, `x-forwarded-user`, `x-user-roles`, `x-forwarded-email`, `x-workspace-jwt`, and gateway cookies (`nocr_sess`, `nocr_refresh`, `nocr_token`) while keeping non-`nocr_*` workspace app cookies, then re-injects verified headers (when `!no-auth`; omitting `authorization` and `x-workspace-jwt` on session-only requests).
- **Cookie-Tossing & Frame Protection**: HTTP `onResponse` strips upstream `Set-Cookie` headers naming `nocr_token`, `nocr_sess`, or `nocr_refresh`, merges gateway cookies via `appendSetCookie()`, drops `x-frame-options`, and updates CSP `frame-ancestors` to include `'self'`.
- **`/_auth/*` Routes (`src/server/routes/proxy-auth.ts`)**: `_auth/token` and `_auth/authorize` force `private` owner-only visibility regardless of `nogoo9/api.*` annotations; `_auth/authorize` validates `response_mode=query|fragment`, rejects control characters/backslashes, and restricts `redirect_uri` to same-origin `${basePrefix}/route/${workspaceId}`; `POST /_auth/refresh` authorizes before IdP refresh, preserves rotated cookies on post-refresh `403`, and returns `503` on transient IdP outages.

---

## 🌐 HTTP Fallback Transport Client (`src/ui/fallback.ts`)

When running the React Web Dashboard directly in a browser outside of an MCP Client host (e.g. Claude Desktop), the dashboard falls back to Streamable HTTP (`/mcp`) using `initHttpFallback` and `callServerToolFallback`, propagating rotated tokens from `x-refreshed-token` response headers cleanly into `localStorage`.

---

## 🔌 WebSocket Upgrade Piping

WebSocket upgrades are intercepted at the HTTP server level in [`src/server/ws-proxy.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/ws-proxy.ts), detaching the HTTP socket parser (`socket.parser = null` per [ADR-028](../decisions/ADR-028-websocket-binary-frame-integrity-and-socket-parser-detachment.md)), validating CRLF safety and `authorizeAndResolveWorkspaceProxy()`, scrubbing and rewriting headers via `buildSanitizedUpstreamHeaders()`, emitting refreshed `Set-Cookie` headers directly on `101 Switching Protocols` responses (without logging raw `Authorization`/`Cookie` headers), and piping binary frames with TCP backpressure handling (run on Node.js per [ADR-029](../decisions/ADR-029-cross-runtime-websocket-proxying-and-e2e-testing-boundary.md)).
