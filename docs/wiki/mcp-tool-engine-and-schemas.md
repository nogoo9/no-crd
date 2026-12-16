# MCP Tool Engine & Schemas

The Model Context Protocol (MCP) server ([`src/mcp/server.ts`](https://github.com/nogoo9/no-crd/blob/main/src/mcp/server.ts)) exposes 24 Kubernetes pod, workspace, template, and diagnostic tools (plus 2 MCP resources) via standard JSON-RPC contracts over Streamable HTTP (`/mcp`) and Stdio transports, gated dynamically by startup Kubernetes SubjectAccessReview (SSAR) RBAC checks (`evaluatePermissions` with a 5-minute TTL cache in [`src/k8s/permissions.ts`](https://github.com/nogoo9/no-crd/blob/main/src/k8s/permissions.ts)).

---

## 🛠️ Registered MCP Tools (24 Tools) & Resources

Default OIDC scopes in [`src/config/auth.ts`](https://github.com/nogoo9/no-crd/blob/main/src/config/auth.ts) are **`nogoo9:read`**, **`nogoo9:write`**, and **`nogoo9:admin`** (corresponding to default roles `viewer`, `user`, and `admin`), or membership in `AUTH_ADMIN_USERS`. Note: when `AUTH_ENABLED=true`, `resolveActiveJwt()` ([`src/mcp/shared.ts`](https://github.com/nogoo9/no-crd/blob/main/src/mcp/shared.ts)) strictly ignores caller-supplied `args.jwtPayload`.

### Workspace Lifecycle Tools (`src/mcp/spawner/index.ts`, `src/mcp/spawner/handlers/index.ts`)
| Tool Name | Minimum Role / Scope | Description |
|---|---|---|
| `list_workspaces` | `viewer` (`nogoo9:read`) | Lists workspace pods accessible to the caller with live state, version drift, and upgrade status reconciliation. |
| `get_workspace` | `viewer` (`nogoo9:read`) | Queries single workspace details, APIs, pod IP, readiness, and routing URLs (owner-isolated unless admin). |
| `get_workspace_events` | `viewer` (`nogoo9:read`) | Returns sorted Kubernetes pod events for workspace lifecycle debugging. |
| `spawn_workspace` | `viewer` (`nogoo9:write`) | Spawns a workspace pod from a template or inline definition (`id`, `templateRef`), enforcing `withUserSpawnLock`, `MAX_WORKSPACES_PER_USER` (ADR-026), `nogoo9/allowed-roles`/`nogoo9/allowed-scopes` (ADR-027), and non-admin PodSpec/label guards (ADR-031). |
| `stop_workspace` | `viewer` (`nogoo9:write`) | Terminates a workspace pod (and cleans up orphaned `-sa` accounts if present). |
| `upgrade_workspace` | `viewer` (`nogoo9:write`) | Performs a non-blocking 1-by-1 template upgrade (recreate + 404 poll for PVCs; side-by-side for stateless pods, ADR-024), enforcing `verifyTemplateAccessOrThrow()` and `inFlightUpgradesByApi`. |
| `upgrade_all_workspaces` | `admin` (`nogoo9:admin`) | Performs non-blocking bulk upgrades across all outdated workspaces in the active namespace while preserving each workspace's original owner (`nogoo9/user-sub`). |

### Pod Management & Cluster Tools (`src/mcp/pods/index.ts`)
| Tool Name | Minimum Role / Scope | Description |
|---|---|---|
| `list_pods` | `viewer` (`nogoo9:read`) | Lists pods (filtered to `nogoo9/managed-by=nogoo9-spawner` when `MANAGED_ONLY=true`) and reports `unmanagedCount`. |
| `get_pod` | `viewer` (`nogoo9:read`) | Retrieves Pod JSON/YAML details (subject to `MANAGED_ONLY` & owner isolation). |
| `create_pod` | `viewer` (`nogoo9:write`) | Creates a managed pod; rejects caller-supplied `app` / `nogoo9/*` labels, reserved annotations, and non-admin privileged specs, stamping `nogoo9/managed-by` and `nogoo9/user-sub`. |
| `patch_pod` | `viewer` (`nogoo9:write`) | Strategic-merge patches a managed pod; rejects reserved labels/annotations and non-admin container/securityContext escalation. |
| `delete_pod` | `viewer` (`nogoo9:write`) | Deletes a managed pod owned by the caller (or any managed pod for admins). |
| `get_pod_logs` | `viewer` (`nogoo9:read`) | Streams stdout/stderr logs from a managed pod container (`tailLines`, `previous`, `limitBytes`). |
| `list_namespaces` | `viewer` (`nogoo9:read`) | Lists accessible cluster namespaces (subject to cluster/namespace mode). |
| `list_registry_images` | `viewer` (`nogoo9:read`) | Queries configured container registry catalogs/tags (`REGISTRY_URL`). |

### Template & Diagnostic Tools (`src/mcp/templates/index.ts`, `src/mcp/namespace.ts`)
| Tool Name | Minimum Role / Scope | Description |
|---|---|---|
| `list_templates` | `viewer` (`nogoo9:read`) | Merges ConfigMap, `TEMPLATES_DIR`, and built-in templates, surfacing `allowedRoles` and `allowedScopes`. |
| `get_template` | `viewer` (`nogoo9:read`) | Retrieves a template's parsed metadata, PodSpec, APIs, and version details. |
| `create_template` | `user` (`nogoo9:write`) | Creates a ConfigMap pod template owned by `nogoo9/user-sub` (blocks shadowing local/built-in names and non-admin privileged specs/annotations). |
| `update_template` | `user` (`nogoo9:write`) | Updates an owned ConfigMap template (legacy unowned templates require admin; local templates are immutable). |
| `delete_template` | `user` (`nogoo9:write`) | Deletes an owned ConfigMap template (legacy unowned templates require admin; local templates are immutable). |
| `create_pod_from_template` | `viewer` (`nogoo9:write`) | Instantiates a raw managed pod from a template, enforcing template role/scope ACLs and non-admin overrides guardrails. |
| `current_namespace` | `viewer` (`nogoo9:read`) | Returns the server's resolved default namespace (`nogoo9` unless overridden) and access mode (`namespace`/`cluster`). |
| `check_permissions` | `viewer` (`nogoo9:read`) | Returns cached/live Kubernetes RBAC matrix and disabled tools. |
| `get_capabilities` | `viewer` (`nogoo9:read`) | Returns `{ enabledTools, managedOnly, authEnabled, isAdmin, version }` for UI capability adaptation. |

- **MCP Resources**: `pod-template://{namespace}/{name}` (registered in [`src/mcp/templates/index.ts`](https://github.com/nogoo9/no-crd/blob/main/src/mcp/templates/index.ts)) and `ui://nogoo9/app` (registered in [`src/ui/index.ts`](https://github.com/nogoo9/no-crd/blob/main/src/ui/index.ts)).

---

## 🔒 Request Context Propagation (ADR-025)

The gateway binds Node.js `AsyncLocalStorage` (`requestContextStore` in [`src/k8s/auth.ts`](https://github.com/nogoo9/no-crd/blob/main/src/k8s/auth.ts)) inside both the global auth `preHandler` (`src/server/auth.ts`) and `/mcp` route execution (`src/server/routes/mcp.ts`) around `transport.handleRequest(standardReq)`. All MCP handlers resolve the caller identity strictly via `resolveActiveJwt()` (`src/mcp/shared.ts`), preventing `args.jwtPayload` spoofing whenever `AUTH_ENABLED=true`.

---

## ⚡ Transports

1. **Streamable HTTP Transport (`/mcp`, `/mcp/`, `/mcp/mcp`)**: Supports `GET`, `POST`, and `DELETE` (`McpSessionManager` in [`src/server/sse.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/sse.ts) with `ownerSub` ownership checks returning `403` on cross-user `mcp-session-id` reuse, max `1000` sessions, `30m` idle eviction; non-`POST` requests return `405` in `STATELESS=true` mode).
2. **Stdio & Dual Transport**: Command-line integration via `nocrd9 --transport stdio` (`-t stdio`) or `TRANSPORT=stdio bun run run:bun` (or `TRANSPORT=both` / `--transport both` in [`src/server-entry.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server-entry.ts) to run HTTP + Stdio together).
