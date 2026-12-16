# Getting Started

`nogoo9` is a platform for agent-driven, on-demand pod orchestration in Kubernetes (k8s/k3s) **without Custom Resource Definitions (CRDs)**. It allows developers and AI agents to dynamically spin up, route to, and manage ephemeral workloads.

![no-crd Dashboard Screenshot](/dashboard_screenshot.png)


## Architecture Topology

<!-- 
PROMPT FOR FUTURE AGENTS:
16:9 dark-mode architecture diagram titled "nogoo9 / no-crd — Architecture Topology" in three columns on #0b0c10:
1. Client Space: "AI Agent / MCP Client" (Streamable HTTP /mcp · Stdio) and "Embedded React Dashboard UI" (OIDC PKCE · /mcp · /route/*).
2. no-crd Gateway (PORT 3000): "MCP Server Engine" (24 Tools · RBAC & Guardrails), "Unified HTTP & WebSocket Proxy" (Header & Cookie Scrubbing), "Auth & Cookie Engine" (OIDC · HMAC nocr_sess · AES nocr_refresh), plus separate bottom box "Pod-Internal Listener (INTERNAL_PORT 3001)" (Peer Session-Key Sync · Zero Secrets RBAC).
3. Kubernetes Cluster & Identity: "OIDC Provider (Keycloak)", "Kubernetes API Server" (Zero-CRD Native Primitives), "Tenant A Workspace Pod" (nogoo9/user-sub), and "Tenant B Workspace Pod" (nogoo9/user-sub).
To regenerate or refine, use the image-generator subagent with this brief.
-->
![Architecture Topology](/architecture_diagram.png)

## Installation

The package is published and available on npm: [@nogoo9/no-crd](https://www.npmjs.com/package/@nogoo9/no-crd).

Add the package to your project or install globally:

```bash
bun install @nogoo9/no-crd
```

## Running the MCP Server

You can run the server using Bun, Deno, or Node.js from the source file `src/server-entry.ts`, run via Docker, or by using the global CLI.

### Using Docker

The official container image is published on GitHub Container Registry (GHCR) as [`ghcr.io/nogoo9/no-crd`](https://github.com/nogoo9/no-crd/pkgs/container/no-crd). You can run the server in a container by mounting your local Kubernetes configuration:

```bash
docker run -d -p 3000:3000 \
  -v "$HOME/.kube/config:/app/.kube/config:ro" \
  -e KUBECONFIG=/app/.kube/config \
  ghcr.io/nogoo9/no-crd:latest
```

### Using Bun (Fastest for HTTP/MCP; use Node.js for WebSocket workspaces)

```bash
bun run src/server-entry.ts
```

> [!WARNING]
> **WebSocket Proxy Limitation in Bun**:
> When running the HTTP server under **Bun**, WebSocket connections (used for terminal/GUI access to workspace pods) will fail or hang due to an open regression in Bun's Node compatibility layer (`socket.write()` drops data on upgraded connections).
> If your workspaces rely on WebSocket proxying (e.g. terminals, Obsidian, VNC), you **must** run the server using **Node.js** (e.g., `npx tsx src/server-entry.ts` or `node dist/server-entry.js`). See [oven-sh/bun#28871](https://github.com/oven-sh/bun/pull/28871) for details.

### Using Node.js

```bash
npx tsx src/server-entry.ts
```

### Using Deno

```bash
deno run --allow-all src/server-entry.ts
```

## Service Startup Sequence

When you boot the `nogoo9-no-crd` server (in HTTP or both transports), the service undergoes a sequential startup validation process to fail fast on configuration errors and prevent unhealthy routing:

```mermaid
graph TD
    Start["1. Start Process"] --> AuthVal["2. Validate Auth Config"]
    AuthVal --> LogSetup["3. Configure LogTape Sinks"]
    LogSetup --> K8sProbe["4. K8s Connectivity Check (listNamespacedPod)"]
    K8sProbe --> Reconcile["5. Schedule Startup Upgrade Reconciliation"]
    Reconcile --> McpRegister["6. Eager MCP Tool Validation"]
    McpRegister --> BindPort["7. Bind Public Port (PORT)"]
    BindPort --> HealthWait["8. Healthz returns 503 while Key Resolves"]
    HealthWait --> ResolSession["9. Resolve Env / Secret or Peer Discovery + Bind INTERNAL_PORT"]
    ResolSession --> Ready["10. Healthz returns 200 OK (Pod Ready)"]
```

### Detailed Startup Steps:

1. **Polyfill & Validation**: Global polyfills (such as `Buffer`) are loaded first for Deno/Node compatibility. If authentication is enabled (`AUTH_ENABLED=true`), startup verifies that `OAUTH_DISCOVERY_URL` or `OAUTH_AUTHORIZATION_URL` is configured (and `INTERNAL_PORT !== PORT`).
2. **Logging Initialization**: Configures `LogTape` logger sinks. If utilizing the `stdio` transport, the console logging outputs are suppressed (`console.log = () => {}`) to preserve stdin/stdout protocol integrity.
3. **Eager Kubernetes Connectivity Check & Upgrade Reconciliation**: Probes the Kubernetes API server using a `listNamespacedPod` request (`limit: 1`). If unreachable, the server exits immediately with actionable hints; otherwise it schedules `reconcileStartupWorkspaces(k8sCtx)` asynchronously to recover any interrupted workspace upgrades.
4. **Eager MCP Tool Registration Validation**: Constructs a throwaway MCP server instance to verify that the pod's RBAC service account holds the required permissions to list resources and register tools.
5. **Public Fastify Server Binding**: Binds the public HTTP/HTTPS listener on `PORT` (`3000`) first. Until the session key finishes resolving, `/healthz` and `/mcp/healthz` return `503 Service Unavailable`.
6. **Background Session Key Resolution & `INTERNAL_PORT` Listener**:
   - First runs `resolveSessionSecretFromEnvOrStore()` (checking `PROXY_SESSION_SECRET` / `JWT_SECRET`, then best-effort Kubernetes Secret `nogoo9-session-key`).
   - Only if neither env nor Secret resolves a key does `resolveSessionSecretWithPeers()` run: discovers sibling controller pods, queries older peers over dedicated pod-internal `INTERNAL_PORT` (`3001`, omitted from Service/Ingress, enforcing sibling pod IP allowlist, `X-Nogoo9-Internal`, and proxy-header rejection), and binds `HOST:INTERNAL_PORT` via `onKeyReady` (falling back to an in-memory random key if solo).
7. **Liveness & Readiness Gate**: Once the key resolves cleanly, `/healthz` and `/mcp/healthz` return `200 OK` (`503` beforehand), preventing Kubernetes ingress traffic from reaching booting pods prematurely.

---

## Configuration

The server can be configured via command-line flags or environment variables.

For the full startup sequence checklist, configuration details, and descriptions of all environment variables, please refer to the [Configuration & Env Variables Guide](./deploy/configuration.md).

