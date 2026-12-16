# Deep Wiki Knowledge Base

Welcome to the **nogoo9 Deep Wiki Knowledge Base**. This section provides deep architectural documentation, component interaction sequence diagrams, state machine specifications, security threat models, and subsystem designs for the `nogoo9` platform.

---

## 🗺️ System Architecture & Subsystems

```mermaid
graph TD
    subgraph Client Layer
        Agent["AI Agent (MCP Client)"]
        UI["Modular React Web Dashboard UI (src/ui/)"]
    end

    subgraph Public Gateway & Proxy Layer (PORT=3000)
        Fastify["Public Fastify Gateway (src/server/index.ts)"]
        AuthModule["OIDC, Cookies & Singleflight Auth (src/auth/, src/k8s/auth.ts, src/server/auth*.ts)"]
        SSEMgr["MCP Session Manager (src/server/sse.ts)"]
        Proxy["Unified HTTP & WS Proxy Kernel (src/server/proxy-common.ts, routes/proxy*.ts, ws-proxy.ts)"]
    end

    subgraph Internal Cluster Listener (INTERNAL_PORT=3001)
        PeerDisc["Pod-Internal Session Key Endpoint (GET /internal/session-key)"]
    end

    subgraph Orchestration Layer
        MCP["MCP Server Engine & Shared Guardrails (src/mcp/server.ts, shared.ts)"]
        Spawner["Zero-CRD Spawner & Upgrade Reconciler (src/mcp/spawner/, src/k8s/)"]
        SessionCascade["5-Step Session Key Cascade (src/k8s/session.ts)"]
    end

    subgraph Kubernetes & External Services
        K8sAPI["Kubernetes API Server"]
        Keycloak["Keycloak OIDC IdP"]
        Storage["S3 / PVC Storage"]
    end

    Agent -->|Streamable HTTP or Stdio| Fastify
    UI -->|OIDC PKCE, Cookies & POST /logout| Fastify
    Fastify --> AuthModule
    AuthModule --> Keycloak
    Fastify --> SSEMgr
    Fastify --> MCP
    MCP --> Spawner
    Spawner -->|Quota, Labels & Role/Scope Checks| K8sAPI
    Fastify --> Proxy
    Proxy -->|Scrubbed Pod IP HTTP/WS Tunnel| Pod["Ephemeral Workspace Pod"]
    SessionCascade --> K8sAPI
    SessionCascade --> PeerDisc
    Pod -->|PreStop Sync / PVC| Storage
```

---

## 📚 Deep Wiki Directory

| Section | Description | Key Topics |
|---|---|---|
| [**Architecture Overview**](./architecture-overview.md) | End-to-end component topology and system boundaries | Zero-CRD primitives, public vs `INTERNAL_PORT` trust boundaries, request pathways, modular UI hooks |
| [**Zero-CRD Pod Lifecycle**](./zero-crd-pod-lifecycle.md) | Pod orchestration & upgrade state machines | Pod spec generation, annotations, PVC recreate vs side-by-side upgrades, concurrency limits (ADR-026), reconciliation |
| [**Auth & Security Model**](./auth-and-security-model.md) | OIDC authentication & cookie crypto | RFC 9728 metadata, HMAC `nocr_sess` + AES-256-GCM `nocr_refresh`, TTL clamping, `AUTH_COOKIE_SECURE` / `TRUST_PROXY`, `POST /logout`, K8s-label `userSub`, pod/template guardrails |
| [**Routing Proxy & Tunneling**](./routing-proxy-and-tunneling.md) | Dynamic reverse proxying & auth modes | `proxy-common.ts` kernel, header/cookie scrubbing, `X-User-Sub` / `X-Forwarded-User` injection, binary WS piping, `token-api` / `inject-headers` / `no-auth` |
| [**Peer Discovery & HA**](./peer-discovery-and-ha.md) | Multi-replica secret negotiation | 5-step cascade, zero-Secrets-RBAC `INTERNAL_PORT` isolation, leader election, sibling IP allowlist, `/healthz` `503` readiness |
| [**MCP Tool Engine & Schemas**](./mcp-tool-engine-and-schemas.md) | MCP protocol implementation | Transport adapters (`http`, `stdio`, `both`), all 24 tools, `AsyncLocalStorage` context (ADR-025), SSAR RBAC cache |
| [**UI & MCP Client Integration**](./ui-and-mcp-client-integration.md) | Frontend web dashboard & client bridge | Modular UI (`src/ui/hooks/` & `components/`), OIDC PKCE + `POST /auth/set-refresh` flow, handshake rules |
