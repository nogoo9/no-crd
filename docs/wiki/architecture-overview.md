# Architecture Overview & System Boundaries

`nogoo9` is an agent-driven platform for on-demand pod orchestration in Kubernetes (k8s/k3s) **without Custom Resource Definitions (CRDs)** or cluster-level operators. It enables AI agents, CLI tools, and web dashboards to dynamically spawn, route traffic to, and manage ephemeral workspace pods.

---

## 🏛️ Architectural Principles

1. **Zero-CRD Philosophy**: Uses native Kubernetes primitives (`Pod`, `ConfigMap`, `PersistentVolumeClaim`, optional `ServiceAccount` when `nogoo9/iam-role-arn` is set, and best-effort `Secret` when permitted) without registering custom resource definitions or requiring cluster-admin CRD or Secrets RBAC permissions.
2. **Isomorphic Runtime Compatibility**: Cross-runtime support for **Bun**, **Deno**, and **Node.js** execution targets pinned via `.prototools` and `.moon/toolchain.yml` (with Node.js recommended in production for binary WebSocket proxying per [ADR-029](../decisions/ADR-029-cross-runtime-websocket-proxying-and-e2e-testing-boundary.md)).
3. **Stateless / Leaderless Gateway**: Multiple gateway replicas run without external databases (Postgres/Redis), resolving a shared session signing secret across replicas via a 5-step cascade (`PROXY_SESSION_SECRET`, `JWT_SECRET`, best-effort K8s Secret `nogoo9-session-key`, pod-internal `INTERNAL_PORT` peer discovery, or in-memory random fallback).
4. **Strict Security & Trust Boundaries**:
   - **Listener Isolation**: Public HTTP/WS/MCP traffic runs on `PORT` (`3000`); sibling peer session-key exchange runs only on `HOST:INTERNAL_PORT` (`3001`, omitted from Services/Ingress and unstarted if env or K8s Secret provides the key).
   - **Proxy Trust & Identity Hardening**: Explicit `TRUST_PROXY` verification, K8s label-safe `AUTH_SUB_JSONPATH` validation (`403` on invalid values), fail-closed scope enforcement, non-admin concurrent workspace quotas (ADR-026), template role/scope restrictions (ADR-027), reserved pod label/annotation rejection (ADR-031), and unified proxy header/cookie scrubbing (ADR-032).
5. **Modular Component Architecture**: Decoupled UI hooks & components (`src/ui/hooks/`, `src/ui/components/`), unified proxy kernel (`src/server/proxy-common.ts`), shared MCP security guards (`src/mcp/shared.ts`), and `AsyncLocalStorage`-backed MCP request context propagation (`requestContextStore` in `src/k8s/auth.ts`, ADR-025).

---

## 🔄 End-to-End Request Flow Sequence

```mermaid
sequenceDiagram
    autonumber
    actor Agent as AI Agent / User
    participant Gateway as Public Fastify Server (PORT=3000)
    participant Auth as Auth & Context (src/server/auth.ts, src/k8s/auth.ts)
    participant IdP as Keycloak OIDC IdP
    participant MCP as MCP Engine (src/mcp/)
    participant Spawner as Spawner Handlers (src/mcp/spawner/)
    participant K8s as Kubernetes API

    Agent->>Gateway: POST /mcp (Call Tool: spawn_workspace)
    Gateway->>Auth: Verify Authorization Bearer / nocr_sess Cookie
    Auth->>IdP: Validate JWT (JWKS / PEM / Introspection)
    IdP-->>Auth: Claims: sub="user-123", roles=["user"], scope="nogoo9:write"
    Auth-->>Gateway: requestContextStore.run({ jwtPayload })
    Gateway->>MCP: Execute spawn_workspace(id, templateRef)
    MCP->>Spawner: resolveActiveJwt (ignores args.jwtPayload when AUTH_ENABLED=true)
    Spawner->>Spawner: Validate ID, userSub, acquire withUserSpawnLock, check quota
    Spawner->>K8s: Fetch Template & Verify access (allowed-roles / allowed-scopes)
    Spawner->>K8s: Reject reserved labels/privileged specs & Create Pod (toDns1123Label)
    K8s-->>Spawner: Pod Created
    Spawner-->>MCP: { id, status: "spawned", podName, namespace }
    MCP-->>Gateway: JSON-RPC Response
    Gateway-->>Agent: JSON-RPC Response
```

---

## 📂 Source Code Map

| Subsystem | Primary Location | Key Responsibilities |
|---|---|---|
| **Server Gateway & Internal Listener** | [`src/server/index.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/index.ts), [`src/server/sse.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/sse.ts) | Public Fastify app (`PORT`), dedicated peer-discovery internal app (`INTERNAL_PORT`), rate limiting, `TRUST_PROXY`, CORS, `McpSessionManager` (`ownerSub` binding) |
| **Auth, Cookies & JWT Parsing** | [`src/auth/`](https://github.com/nogoo9/no-crd/blob/main/src/auth/index.ts), [`src/server/auth.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/auth.ts), [`src/k8s/auth.ts`](https://github.com/nogoo9/no-crd/blob/main/src/k8s/auth.ts), [`src/k8s/session.ts`](https://github.com/nogoo9/no-crd/blob/main/src/k8s/session.ts) | OIDC discovery, key-bound JWT verification, fail-closed scopes/roles, K8s-label `sub` validation, HMAC `nocr_sess` + AES-256-GCM `nocr_refresh`, Issue #33 TTL clamping, singleflight refresh, `requestContextStore` |
| **Unified Proxy & Tunneling** | [`src/server/proxy-common.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/proxy-common.ts), [`src/server/routes/proxy.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/routes/proxy.ts), [`src/server/routes/proxy-auth.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/routes/proxy-auth.ts), [`src/server/ws-proxy.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/ws-proxy.ts) | Path normalization/traversal blocking, pod routing, API visibility ACLs, header/cookie scrubbing, HTTP/WS proxying, `_auth/*` workspace endpoints |
| **MCP Engine & Guardrails** | [`src/mcp/server.ts`](https://github.com/nogoo9/no-crd/blob/main/src/mcp/server.ts), [`src/mcp/shared.ts`](https://github.com/nogoo9/no-crd/blob/main/src/mcp/shared.ts) | Tool & resource registration, `resolveActiveJwt`, non-admin PodSpec/annotation guardrails |
| **Spawner & Upgrade Reconciler** | [`src/mcp/spawner/`](https://github.com/nogoo9/no-crd/blob/main/src/mcp/spawner/index.ts) | Workspace spawn, stop, non-blocking upgrade (`upgrade.ts`), startup/lazy reconciliation (`upgrade-reconciler.ts`), concurrency quota enforcement (`MAX_WORKSPACES_PER_USER`) |
| **Kubernetes Helpers** | [`src/k8s/`](https://github.com/nogoo9/no-crd/blob/main/src/k8s/index.ts) | Cross-runtime HTTP/K8s client, pod spec construction, annotation expansion, SSAR RBAC cache, local templates |
| **Peer Discovery & Session Keys** | [`src/k8s/session.ts`](https://github.com/nogoo9/no-crd/blob/main/src/k8s/session.ts), [`src/server/index.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/index.ts) | 5-step key cascade, leader election, `INTERNAL_PORT` sibling IP verification |
| **Frontend UI** | [`src/ui/app.tsx`](https://github.com/nogoo9/no-crd/blob/main/src/ui/app.tsx), [`src/ui/hooks/`](https://github.com/nogoo9/no-crd/blob/main/src/ui/hooks/useOidcAuth.ts), [`src/ui/components/`](https://github.com/nogoo9/no-crd/blob/main/src/ui/components/WorkspaceCard.tsx) | React web dashboard, `useOidcAuth` & `useMcpClient` hooks, HTTP fallback transport (`src/ui/fallback.ts`), dashboard cards & modals |
