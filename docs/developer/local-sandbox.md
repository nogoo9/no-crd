# Local Sandbox (k3d & Keycloak)

This guide covers setting up a local development sandbox using `k3d` (a lightweight wrapper to run k3s in Docker) and a containerized Keycloak SSO instance to test OIDC authentication and reverse proxy routing.

---

## ☸️ 1. Bootstrapping the local k3d cluster

The repository includes helper scripts to provision a local cluster with a built-in container registry and Keycloak:

### 🚀 Automatic Setup
The easiest way to bootstrap the cluster is using the Moon task runner:
```bash
# Spin up cluster, local registry, and deploy manifests
moon run k3d:bootstrap
```

This runs the script located in [`infra/k3d/bootstrap.sh`](https://github.com/nogoo9/no-crd/blob/main/infra/k3d/bootstrap.sh) which:
1. Creates a local registry named `nogoo9-registry.localhost` on port `5001`.
2. Spins up a `k3d` cluster named `nogoo-dev` (kubectl context `k3d-nogoo-dev`).
3. Creates namespace `nogoo9` and binds zero-Secrets-RBAC permissions for `nogoo-mcp`.
4. Deploys Keycloak (`http://localhost:8080/auth`) and ingress routing inside namespace `nogoo9`.

Other useful Moon tasks (`infra/k3d/moon.yml`, `moon.yml`):
- `moon run k3d:start` / `moon run k3d:teardown`
- `moon run mcp:deploy` (build & push local Docker image + rollout restart)
- `moon run mcp:demo` (bootstrap cluster and run auth E2E)

---

## 🔑 2. Testing OIDC Auth Locally

The local Keycloak realm (`infra/k3d/manifests/keycloak/realm-configmap.yaml`) is preconfigured with:
- **Issuer URL**: `http://localhost:8080/auth/realms/nogoo9`
- **PKCE Client ID**: `nogoo9-mcp`
- **Ingress Base URL**: `http://localhost:8080/nocr/` (MCP at `http://localhost:8080/nocr/mcp`; Keycloak client `redirectUris` allow `*` and `http://localhost:6274/*`)

### Default Test Credentials
Use the following accounts (password `password`) to validate roles, scopes, and custom JSONPath claims:

| Username | Password | Assigned Roles | Purpose |
|---|---|---|---|
| `admin` | `password` | `nogoo9-admin`, `offline_access` | Cluster admin role + `nogoo9:admin` scope |
| `writeuser` | `password` | `mcp-reader`, `mcp-writer`, `offline_access` | Workspace write/template user |
| `readuser` | `password` | `mcp-reader`, `offline_access` | Read-only viewer (`viewer` role, spawns own workspaces) |

*(Additional E2E test users `upperuser`, `nesteduser`, and `badsubuser` are provisioned with password `password` to test uppercase/nested/invalid `AUTH_SUB_JSONPATH` subjects.)*

### Testing Endpoint Access & Live k3d E2E Suites
Access the local Ingress UI at:
`http://localhost:8080/nocr/`

Run the full k3d cluster E2E test suites:
```bash
moon run mcp:test-e2e-auth
bun run scripts/test-e2e-upgrade.ts
bun run scripts/test-e2e-workspace-limits-and-templates.ts
```

For detailed client scopes configuration and custom claim mapping, see the [SSO & OIDC Authentication Guide](../deploy/sso-identity.md).
