# System Design & Core Architecture

`@nogoo9/no-crd` is designed to be hosted in a Kubernetes cluster as a multi-tenant platform service. It empowers developers and AI agents to spin up containerized workspaces dynamically and route traffic securely to those containers without exposing cluster-level operators or custom resource definitions (CRDs).

This guide walks you through the end-to-end implementation details of the routing proxy, the Backend for Frontend (BFF) authentication flows, the spawner's pod transformation mechanics, and the cluster-wide session key resolution system.

---

## 🏗️ Architecture Topology

The service sits between users (or their IDE-based AI agents) and the Kubernetes API server, acting as both an MCP server gateway and a reverse routing proxy:

<!-- 
PROMPT FOR FUTURE AGENTS:
This image is a professional software architecture diagram for 'nogoo9-no-crd'.
Prompt used for generation:
"A professional and modern software architecture diagram for a system called 'nogoo9-no-crd'. The diagram is laid out horizontally in a sleek dark theme with three clean columns or spaces: 1. Client Space (left): showing boxes for 'AI Agent / MCP Client' and 'Pod Manager UI Dashboard'. 2. MCP Server Gateway (middle): showing boxes for 'MCP Server Entrypoint', 'HTTP Routing Proxy', and 'Auth Engine: RBAC & ABAC'. 3. Kubernetes Cluster (right): showing 'Kubernetes API Server', 'Tenant A Workspace Pod', and 'Tenant B Workspace Pod'. Clear, glow-effect arrows connect them: Agent connects to MCP Entrypoint; UI connects to Routing Proxy; both query the Auth Engine; MCP Entrypoint sends commands to Kubernetes API; Routing Proxy forwards traffic directly to Tenant Pods; Kubernetes API Server orchestrates the Tenant Pods. Premium design with soft gradient glows, clean sans-serif typography, and subtle tech aesthetics."
To regenerate or refine, use the generate_image tool with this prompt.
-->
![Architecture Topology](/architecture_diagram.png)

### Key Internal Components
1. **MCP Server Gateway**: Processes incoming tool requests via Stdio or SSE transport.
2. **HTTP Routing Proxy**: A built-in Fastify-based proxy that maps incoming subpath traffic (`/route/<workspace-id>/*`) directly to the corresponding Pod IP inside the cluster.
3. **Auth Engine (RBAC/ABAC)**: Validates OpenID Connect (OIDC) JWT claims, matches scopes/roles, and maps identity to Kubernetes namespaces.
4. **Workspace Spawner**: Interacts with the Kubernetes API to orchestrate Pod lifecycles, inject init-containers, mount volumes, and manage ServiceAccounts.

---

## 🔌 End-to-End Workspace Proxying

The reverse proxy allows direct web or WebSocket access to containerized workspace interfaces (e.g. terminals, Obsidian, or VNC desktops) via the URL path:
```
http://<mcp-gateway-host>/route/<workspace-id>/<subpath>
```

### 1. Request Interception & Authentication Guard
The proxy flow is unified across HTTP, WebSocket, and `/_auth/*` via `authorizeAndResolveWorkspaceProxy()` and `buildSanitizedUpstreamHeaders()` in [`src/server/proxy-common.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/proxy-common.ts), invoked by `proxyPreHandler` in [`src/server/auth.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/auth.ts) and registered in [`src/server/routes/proxy.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/routes/proxy.ts).

```mermaid
sequenceDiagram
    autonumber
    actor User as Browser / Client
    participant Proxy as Proxy Gateway (proxyPreHandler)
    participant K8s as Kubernetes API
    participant Pod as Workspace Pod

    User->>Proxy: GET /route/workspace-abc/index.html
    Proxy->>Proxy: Validate workspaceId, subpath traversal, & auth/cookies
    alt Unauthenticated or Unauthorized (when AUTH_ENABLED=true)
        Proxy-->>User: 401 Redirect to /?redirect_uri=... or 403 Forbidden
    end
    Proxy->>K8s: Query Pods with labels Type=workspace, ID=workspace-abc
    alt Pod not found
        Proxy-->>User: 404 Not Found
    else Pod found (Phase != Running or PodIP missing)
        Proxy-->>User: 503 Service Unavailable (Waiting to boot)
    end
    Proxy->>Proxy: Enforce API visibility/method ACLs & scrub inbound headers/nocr_* cookies
    Proxy->>Pod: Forward request to active Pod IP
    Pod-->>Proxy: Return response stream
    Proxy->>User: Pipe response (strip upstream nocr_* Set-Cookie & appendSetCookie)
```

### 2. Token Bootstrap & Path-Scoped Cookies
Because standard web elements (like `<a>` links or `<iframe>` tags) cannot send custom authorization headers, the gateway implements a path-scoped cookie bootstrapping protocol:

1. **Redirect Bootstrap**: When a user launches a workspace, the dashboard redirects them to `/route/<workspace-id>/?token=<JWT_TOKEN>`.
2. **Cookie Issuance (`nocr_token`)**: The proxy intercepts this request, validates the token, and writes an HttpOnly, path-scoped cookie:
   ```http
   Set-Cookie: nocr_token=<JWT_TOKEN>; Path=/route/<workspace-id>/; SameSite=Lax; HttpOnly; Max-Age=<ttl>
   ```
   The `Max-Age` is clamped via `min(remainingSeconds, PROXY_TOKEN_COOKIE_TTL)` (default ceiling `86400`s, omitting/clearing expired tokens).
3. **Path-Scoped Exclusivity**: Because the cookie's path is strictly limited to `/route/<workspace-id>/`, other workspaces cannot see or retrieve this token, preventing cross-workspace token leaks.
4. **Header Scrubbing & Injections**: Inbound `host`, `x-user-sub`, `x-forwarded-user`, `x-user-roles`, `x-forwarded-email`, `x-workspace-jwt`, `authorization` (when session-only), and gateway `nocr_*` cookies are scrubbed unconditionally (`buildSanitizedUpstreamHeaders`), and for non-`no-auth` workspaces the gateway injects verified headers:
   - `x-user-sub` & `x-forwarded-user`: The verified K8s-label-safe OIDC subject.
   - `x-user-roles`: Comma-separated list of the user's OIDC roles.
   - `x-forwarded-email`: Caller's email claim (when present).
   - `x-workspace-jwt`: The raw JWT token (if `AUTH_INJECT_WORKSPACE_JWT` is `true` and a raw token is present).
   - `authorization`: Rewritten as `Bearer <JWT_TOKEN>` (when a raw token is present).

> [!WARNING]
> **WebSocket Limitations under Bun**:
> Due to a socket write regression in Bun's Node compatibility layer, upgraded WebSocket connections will drop data. If your workspaces require WebSockets (e.g. VS Code, VNC, web terminals), you **must** run the gateway using **Node.js** (e.g. `npx tsx src/server-entry.ts`).

---

## 🔒 Backend for Frontend (BFF) & Auth Flows

The built-in React Dashboard in [`src/ui/app.tsx`](https://github.com/nogoo9/no-crd/blob/main/src/ui/app.tsx) and [`src/ui/hooks/useOidcAuth.ts`](https://github.com/nogoo9/no-crd/blob/main/src/ui/hooks/useOidcAuth.ts) handles user logins and active token maintenance.

### Authentication Handshake

```mermaid
sequenceDiagram
    autonumber
    actor User as Developer / Agent
    participant UI as React Dashboard (useOidcAuth)
    participant IdP as Identity Provider (e.g. Keycloak)
    participant BFF as Gateway Backend (mcp.ts / auth.ts)

    User->>UI: Click Login
    UI->>IdP: Authorization request (PKCE flow + OAuth state)
    IdP-->>UI: Callback with Auth Code (?code=...&state=...)
    UI->>IdP: POST tokenEndpoint { code, code_verifier }
    IdP-->>UI: Access Token + Refresh Token
    UI->>UI: Store Access Token in localStorage ("nocr_token")
    UI->>BFF: POST /auth/set-refresh { refresh_token, refresh_expires_in } (Bearer)
    BFF-->>UI: Set-Cookie: nocr_refresh (AES-256-GCM HttpOnly)
    UI->>BFF: GET /permissions (mintGatewaySession)
    BFF-->>UI: Set-Cookie: nocr_sess (HMAC-signed HttpOnly)
```

### Token Maintenance & Proactive Silent Refresh
1. **Browser Access Token (`localStorage`)**: The short-lived OIDC Access Token (`access_token || id_token`) is kept in `localStorage` (`"nocr_token"`), synced when rotated tokens return on `x-refreshed-token`, and removed on `POST /logout`.
2. **Encrypted Refresh Cookie (`nocr_refresh`)**: Sent once via `POST /auth/set-refresh` and stored encrypted via **AES-256-GCM** using a key derived from the gateway's session secret (never touching JavaScript storage), scoped to `Path=${basePrefix}/`.
3. **Transparent Gateway Refresh**: If a request arrives with an expired access token (or on `auth-require-token="true"` workspaces with a session-only cookie), the gateway's auth hook in [`src/server/auth.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/auth.ts) (and `ws-proxy.ts` for WebSockets) decrypts `nocr_refresh`, exchanges it via `OAUTH_SERVER_TOKEN_URL` with the IdP, and updates `nocr_sess`, `nocr_refresh`, and `nocr_token` via `appendSetCookie()`.

### Cookie TTL Alignment

Each cookie's `Max-Age` is dynamically derived from the actual token lifetime rather than using a static value:

| Cookie | TTL Source | Configured Upper Bound (`min()`) | Default |
|---|---|---|---|
| `nocr_token` | JWT `exp` claim (remaining seconds) | `PROXY_TOKEN_COOKIE_TTL` | 86400 (24h) |
| `nocr_refresh` | IdP's `refresh_expires_in` response field | `PROXY_REFRESH_COOKIE_TTL` | 604800 (7d) |
| `nocr_sess` | Always uses config value | `PROXY_SESSION_TTL` | 1800 (30m) |

`PROXY_TOKEN_COOKIE_TTL` and `PROXY_REFRESH_COOKIE_TTL` act as strict upper-bound caps (`min(claimRemaining, configuredMax)`, Issue `#33`), preventing long-lived JWT or IdP claims from overriding an operator-configured cookie lifetime ceiling. Non-finite or `<= 0` claim values fall back safely or clear expired tokens immediately.

> [!TIP]
> If your Identity Provider does not return `refresh_expires_in` in its token response (e.g. Auth0, some Okta configurations), set `PROXY_REFRESH_COOKIE_TTL` to match your IdP's refresh token lifetime. Keycloak returns this field automatically.

### Stale Cookie Cleanup

When the gateway attempts a transparent refresh and the IdP **definitively rejects** the refresh token (HTTP `400`/`401` or `invalid_grant`/`invalid_token`), the gateway clears the stale `nocr_refresh` cookie (`Path=${basePrefix}/`, `AUTH_COOKIE_SECURE`-aware); transient `5xx`/network errors preserve the cookie so temporary IdP outages do not evict sessions:

```http
Set-Cookie: nocr_refresh=; Path=<basePrefix>/; SameSite=Lax; HttpOnly; Max-Age=0
```

Without this cleanup, every subsequent request would make a futile round-trip to the IdP that's guaranteed to fail, adding unnecessary latency and IdP load. After clearing, the user is redirected to re-authenticate via the normal SSO flow.

### Refresh Token Rotation & Singleflight Deduplication

The gateway fully supports **refresh token rotation** — where the IdP issues a new refresh token with every refresh grant and invalidates the old one. This is a common security hardening (e.g. Keycloak's "Revoke Refresh Token" setting).

The challenge with rotation is **concurrent requests**: if multiple browser requests arrive simultaneously with the same expired access token, they would all try to use the same refresh token. With strict rotation, only the first succeeds — the rest would find the token already revoked.

To prevent this, the gateway implements a **singleflight pattern** in [`src/server/auth-singleflight.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/auth-singleflight.ts), invoked by `performTokenRefresh` in [`src/server/auth.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/auth.ts):

```mermaid
sequenceDiagram
    autonumber
    participant A as Request A
    participant B as Request B
    participant C as Request C
    participant GW as Gateway (singleflight)
    participant IdP as Identity Provider

    A->>GW: refresh(token_v1)
    Note over GW: No in-flight request → start refresh
    GW->>IdP: POST /token (grant_type=refresh_token)
    B->>GW: refresh(token_v1)
    Note over GW: In-flight hit → coalesce
    C->>GW: refresh(token_v1)
    Note over GW: In-flight hit → coalesce
    IdP-->>GW: token_v2 (rotated)
    GW-->>A: token_v2
    GW-->>B: token_v2 (same result)
    GW-->>C: token_v2 (same result)
    Note over GW: Cleanup in-flight entry
```

All concurrent requests sharing the same **SHA-256 hex digest** of the decrypted refresh token coalesce onto a single IdP round-trip (`RECENT_REFRESH_GRACE_MS = 5000 ms` post-settlement grace cache prevents slightly staggered parallel requests from burning rotated single-use refresh tokens), while `validateTokenAudience()` runs per caller outside the shared promise.

---

## ☸️ Template-to-Pod Transformation Engine

When a user calls `spawn_workspace` (implemented in [`src/mcp/spawner/handlers/index.ts`](https://github.com/nogoo9/no-crd/blob/main/src/mcp/spawner/handlers/index.ts)), the spawner executes a multi-phase compilation flow to construct the final Kubernetes `Pod` manifest:

```mermaid
graph TD
    TemplateRef["1. Read Template Source (ConfigMap Spec or local file)"] --> Interpolate["2. Interpolate Variables (${{user}}, ${{workspace_id}})"]
    Interpolate --> ApplyAnnotations["3. Apply Spawner Annotations"]
    ApplyAnnotations --> SA_Check{"4. Check 'nogoo9/iam-role-arn'"}
    SA_Check -- Yes --> ProvisionSA["5. Provision ServiceAccount + Annotation"]
    SA_Check -- No --> StampMeta["6. Stamp Metadata Labels & Annotations"]
    ProvisionSA --> StampMeta
    StampMeta --> Deploy["7. Post Pod Manifest (createNamespacedPod)"]
```

### Spawner Annotation Mutations
During step 3, the engine in [`src/k8s/annotations.ts`](https://github.com/nogoo9/no-crd/blob/main/src/k8s/annotations.ts) reads specific template annotations to morph the pod specification:

* **Init Container Injection (`nogoo9/init-image` & `nogoo9/init-command`)**:
  Appends a dynamic container named `spawner-init` to `initContainers`. If `nogoo9/init-share-volumes` is not explicitly set to `"false"`, it inherits all volume mounts of the primary container, letting you run git clones or asset downloads before the main app boots.
* **Pre-Stop Cleanups (`nogoo9/pre-stop-command`)**:
  Allows graceful state synchronization. 
  - *Inline mode (default)*: Inserts a `lifecycle.preStop.exec` command directly into the primary container.
  - *Sidecar mode (`nogoo9/pre-stop-sidecar-image`)*: Adds a companion container named `spawner-sidecar`. The pre-stop command is attached to the sidecar, which sleeps infinitely during standard execution but triggers its cleanup execution upon container termination.
* **AWS IAM Role Integration (`nogoo9/iam-role-arn`)**:
  When specified, the spawner automatically creates a Kubernetes `ServiceAccount` stamped as:
  ```yaml
  apiVersion: v1
  kind: ServiceAccount
  metadata:
    name: ws-sa-<workspace-id>
    annotations:
      eks.amazonaws.com/role-arn: <role-arn-value>
  ```
  The pod spec's `serviceAccountName` is then rewritten to bind this account, mapping AWS IAM credentials natively via EKS IRSA.

---

## 🔑 Session Secret Negotiation & Cluster Peer Discovery

All session cookies (`nocr_sess` and `nocr_refresh`) are signed/encrypted via HMAC-SHA256 and AES-256-GCM. To support horizontal pod scaling (multi-replica gateway setups) without requiring database backends, replicas dynamically negotiate and share a unified session key on boot.

### The 4-Step Resolution Cascade
The resolution flow resides in `resolveSessionSecret` inside [`src/k8s/session.ts`](https://github.com/nogoo9/no-crd/blob/main/src/k8s/session.ts):

```mermaid
graph TD
    Start["Boot Process"] --> EnvCheck{"1. Check Environment Variables"}
    EnvCheck -- "PROXY_SESSION_SECRET / JWT_SECRET set" --> AdoptEnv["Adopt Env Key"]
    EnvCheck -- Not set --> SecretCheck{"2. Check Kubernetes Secret (nogoo9-session-key)"}
    SecretCheck -- "Secret exists / RBAC writable" --> AdoptSecret["Adopt Secret Key / Create if missing"]
    SecretCheck -- "403 Forbidden (restricted RBAC)" --> PeerCheck{"3. Peer Discovery (Pod-internal INTERNAL_PORT:3001 /internal/session-key)"}
    PeerCheck -- "Successfully queried sibling controller pod" --> AdoptPeer["Adopt Sibling Key"]
    PeerCheck -- "No peers / Connection timeout" --> InMemory["4. In-Memory Random Key (Single-replica fallback)"]
```

### Eager Blocking Healthchecks & Internal Listener Isolation

For zero-secrets-RBAC peer discovery, `/internal/session-key` is bound on a dedicated pod-internal Fastify listener (`INTERNAL_PORT`, default `3001`, excluded from Services and Ingress) rather than the public traffic port (`PORT`). It is enabled only when step 1/step 2 (`env`/`Secret`) do not resolve a key, rejects any forwarded/proxy headers (`403`), requires `timingSafeEqual` matching of `X-Nogoo9-Internal` against the namespace, excludes spawned workspace pods from both peer discovery and caller allowlists, and verifies the caller's socket IP belongs to an active sibling controller pod (`15s` cache / `2s` miss refresh).

Until `resolveSessionSecret` resolves a key, the `/healthz` and `/mcp/healthz` endpoints respond with a **`503 Service Unavailable`** status:

1. Under Kubernetes, a booting pod remains in the "Unhealthy" ingress pool.
2. The ingress router blocks external user traffic from routing to this replica.
3. Once the key is resolved (either successfully reading from a secret, querying a peer, or falling back to in-memory generation), `/healthz` switches to **`200 OK`**.
4. The pod shifts to "Ready" status and is safely added to the traffic rotation.

---

## 🔍 Troubleshooting & Debugging

If workspaces fail to route or compile, use this checklist to narrow down the root cause:

### 1. Ingress and Cookie Routing Loop
If OIDC redirects loop infinitely, ensure that:
- `BASE_URL` matches your ingress routing prefix.
- The browser cookie path rules align. Cookies like `nocr_token` are path-scoped. If the gateway is running behind a proxy subpath (e.g. `/gateway/no-crd`), the cookie path prefix is adjusted accordingly to prevent the browser from omitting the token on subsequent resource calls (see [ADR-011](../decisions/ADR-011-ui-base-url-and-cookie-path-consistency.md)).

### 2. Session Secret Adoption Failure
Check pod logs for:
`"Session key generated in-memory. Multi-replica deployments should set PROXY_SESSION_SECRET..."`
If you see this warning across multiple replicas, they do not share a session key. A cookie signed by replica A will be rejected as corrupted by replica B. Set `PROXY_SESSION_SECRET` explicitly in the container deployment `env` list.

### 3. Permission Errors during Pod Spawning
If spawning fails, run:
```bash
kubectl auth can-i create pods --as=system:serviceaccount:<namespace>:nogoo-mcp
```
The server checks RBAC permissions eagerly on startup. Ensure the service account running the gateway pod has the permissions described in the [RBAC Permissions Guide](./rbac-permissions.md).
