# ADR-011: UI BASE_URL Contract and Cookie Path Consistency

## Status

Accepted

## Date

2026-05-29

## Context

The server supports a `BASE_URL` environment variable (e.g., `/gateway/no-crd`) that prefixes all HTTP routes when deployed behind a reverse proxy or API gateway. Fastify registers all routes under `{ prefix: basePrefix }`, so a route defined as `/mcp` is served at `/gateway/no-crd/mcp`.

The UI dashboard runs in the browser and needs to make API calls to the server. It also constructs workspace links and handles OIDC redirect flows. All of these must resolve correctly regardless of whether `BASE_URL` is set or not.

Two issues were identified during an audit of the UI's HTTP calls:

1. **Hardcoded `localhost:3000` fallback**: The UI's HTTP transport initialization tried `http://localhost:3000/mcp` as a fallback endpoint. This is unreachable in production or k3d ingress deployments (port 3000 is only accessible inside the cluster), causing `ERR_CONNECTION_REFUSED` errors and unnecessary startup delays.

2. **`/logout` missing `basePath`**: The logout button fetched `/logout` without the `basePath` prefix, resulting in a 404 when `BASE_URL` is configured.

A third concern was raised about cookie `Path` values: the proxy sets `nocr_token` cookies with `Path=/route/{id}/` (without `basePrefix`), and the logout handler clears them with the same raw path. The question was whether this mismatch with the actual URL path (which includes `basePrefix`) would cause cookies to persist after logout.

## Decision

### 1. UI `basePath` Contract

The server injects `window.__NOCR_BASE_URL__` into the HTML page via `loadUiHtml()`. The UI reads this as `basePath`:

```typescript
const basePath = (window as any).__NOCR_BASE_URL__ || "";
```

**All UI fetch calls to server endpoints MUST prefix their paths with `basePath`.** This includes:

| Endpoint | Path Pattern |
|----------|-------------|
| MCP transport | `${basePath}/mcp` |
| Permissions & session minting | `${basePath}/permissions` |
| Refresh cookie handoff | `POST ${basePath}/auth/set-refresh` |
| Routing proxy links | `${basePath}/route/${id}/${path}` |
| Theme list | `${basePath}/api/themes` |
| Theme CSS file | `${basePath}/api/themes/${id}.css` |
| Logout (`POST`-only) | `POST ${basePath}/logout` |

OIDC redirect URIs use `` `${window.location.origin}${basePath}/ui` `` (`src/ui/hooks/useOidcAuth.ts`), keeping callbacks aligned with the configured subpath. (`GET ${basePath}/logout` is rejected with `405 Method Not Allowed` per [ADR-032](./ADR-032-unified-proxy-trust-boundary-and-session-isolation.md).)

### 2. No Hardcoded `localhost` URLs

The `http://localhost:3000/mcp` fallback was removed. The relative same-origin path `${basePath}/mcp` works in all deployment scenarios:

- **Local dev** (`bun run dev:bun`): origin is `http://localhost:3000`, `basePath` is `""`, resolves to `/mcp` ✓
- **k3d ingress** (`localhost:8080`): origin is `http://localhost:8080`, `basePath` is `""`, resolves to `/mcp` via ingress ✓
- **Subpath proxy** (`example.com/gateway/no-crd`): `basePath` is `/gateway/no-crd`, resolves to `/gateway/no-crd/mcp` ✓

### 3. Cookie Path Consistency

Analysis confirmed that cookie paths are **consistent** between set and clear operations:

| Operation | Location | Cookie Path |
|-----------|----------|-------------|
| **Set** `nocr_token` | `proxy.ts` / `auth.ts` / `proxy-auth.ts` / `ws-proxy.ts` | `Path=${basePrefix}/route/${id}/` |
| **Clear** `nocr_token` | `mcp.ts` / `auth.ts` / `proxy-auth.ts` | `Path=${basePrefix}/route/${id}/` and `/` |
| **Set** `nocr_sess` | `auth.ts` / `proxy-auth.ts` / `ws-proxy.ts` | `Path=${basePrefix}/` (`/` when `basePrefix === ""`) |
| **Clear** `nocr_sess` | `mcp.ts` logoutHandler | `Path=${basePrefix}/` (`/` when `basePrefix === ""`) |
| **Set** `nocr_refresh` | `mcp.ts` / `auth.ts` / `proxy-auth.ts` / `ws-proxy.ts` | `Path=${basePrefix}/` (`/` when `basePrefix === ""`) |
| **Clear** `nocr_refresh` | `mcp.ts` / `auth.ts` / `proxy-auth.ts` / `ws-proxy.ts` | `Path=${basePrefix}/` (`/` when `basePrefix === ""`) |

Both set and clear use the same paths (with `basePrefix` for workspace-scoped cookies). This works because:

- Fastify's `{ prefix: basePrefix }` affects URL routing, not the `Set-Cookie` header value.
- The `Path` attribute in `Set-Cookie` is a literal string sent to the browser.
- The browser matches cookies based on the `Path` value, not the URL the response came from.
- Since both operations write the same `Path` value, clearing always matches what was set.

> **Note**: As of [ADR-019](./ADR-019-split-network-oidc-issuer-and-cookie-path-alignment.md), workspace-scoped cookies (`nocr_token`) include the `basePrefix` to ensure correct browser scoping across subpath deployments. The original design used raw paths without `basePrefix`, but this was corrected when split-network OIDC deployments exposed cookie isolation issues.

**Important caveat**: If the reverse proxy rewrites cookie paths (some do), this could break. The current design assumes the proxy is transparent to `Set-Cookie` headers, which is the standard behavior for k8s Ingress controllers and most API gateways.

## Alternatives Considered

### Prefix cookie paths with `basePrefix`

- Pros: Cookies would match the actual URL path visible in the browser
- Cons: ~~Unnecessary~~ — Initially rejected, but later adopted via [ADR-019](./ADR-019-split-network-oidc-issuer-and-cookie-path-alignment.md) when subpath deployments exposed cookie scoping issues.

### Keep the `localhost:3000` fallback behind a dev-mode flag

- Pros: Would still work for the niche case of opening the UI from a different dev server
- Cons: No real use case — in local dev the page is served from `localhost:3000` so the relative path works. The flag adds complexity for zero practical benefit.
- Rejected: YAGNI. The relative path covers all real scenarios.

## Consequences

- All UI API calls are now audited and consistently use `basePath`
- No hardcoded localhost URLs remain in production code
- Cookie path behavior is documented with inline comments referencing this ADR
- Future developers modifying cookie-setting code should maintain the path consistency documented here

## Amendments

| Date | Change |
|------|--------|
| 2026-12-15 | Aligned `nocr_sess` and `nocr_refresh` `Path` across all set/clear sites (`auth.ts`, `proxy-auth.ts`, `mcp.ts`) to `${basePrefix}/` (`/` when `basePrefix === ""`) per ADR-019. |
| 2026-12-11 | Added `AUTH_COOKIE_SECURE` (`auto`/`true`/`false`) + `TRUST_PROXY` handling so `Path`-matched set/clear cookie attributes (including `Secure` via `formatCookie()`/`formatClearCookie()` and `appendSetCookie()` deduplication) stay aligned behind TLS-terminating Ingress/proxies. |
| 2026-06-13 | Updated cookie path table to reflect that `nocr_token` now uses `${basePrefix}/route/${id}/` (with basePrefix), as corrected by ADR-019. Updated Alternative A to note it was later adopted. Added cross-reference to ADR-019. |
