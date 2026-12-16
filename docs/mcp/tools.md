# MCP Tools Reference

This reference details the Model Context Protocol (MCP) tools (24 registered tools) and MCP resources exposed by `@nogoo9/no-crd`. AI agents and API clients use these tools to manage pods, templates, isolated agent sandboxes, and query permissions.

> [!NOTE]
> When `AUTH_ENABLED=true`, caller-supplied `jwtPayload` arguments are **strictly ignored** on every tool in favor of the verified request identity propagated via `AsyncLocalStorage` ([ADR-025](../decisions/ADR-025-async-local-storage-mcp-request-context.md), [ADR-031](../decisions/ADR-031-fail-closed-identity-validation-and-pod-guardrails.md)).

---

## 🗂️ Table of Contents
1. [Diagnostics & Utility Tools](#diagnostics-utility-tools)
   - [`current_namespace`](#current-namespace)
   - [`check_permissions`](#check-permissions)
   - [`get_capabilities`](#get-capabilities)
2. [Pod Management Tools](#pod-management-tools)
   - [`list_pods`](#list-pods)
   - [`get_pod`](#get-pod)
   - [`create_pod`](#create-pod)
   - [`patch_pod`](#patch-pod)
   - [`delete_pod`](#delete-pod)
   - [`get_pod_logs`](#get-pod-logs)
   - [`list_namespaces`](#list-namespaces)
   - [`list_registry_images`](#list-registry-images)
3. [Pod Template Tools](#pod-template-tools)
   - [`list_templates`](#list-templates)
   - [`get_template`](#get-template)
   - [`create_template`](#create-template)
   - [`update_template`](#update-template)
   - [`delete_template`](#delete-template)
   - [`create_pod_from_template`](#create-pod-from-template)
4. [Agent Workspace (Spawner) Tools](#agent-workspace-spawner-tools)
   - [`list_workspaces`](#list-workspaces)
   - [`get_workspace`](#get-workspace)
   - [`spawn_workspace`](#spawn-workspace)
   - [`stop_workspace`](#stop-workspace)
   - [`get_workspace_events`](#get-workspace-events)
   - [`upgrade_workspace`](#upgrade-workspace)
   - [`upgrade_all_workspaces`](#upgrade-all-workspaces)
5. [MCP Resources](#mcp-resources)

---

## Diagnostics & Utility Tools

### `current_namespace`
Returns the default namespace and scope (mode) currently bound to the MCP server.

* **Inputs:** None
* **Example Call:**
```json
{}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "Namespace: nogoo9\nMode: cluster"
    }
  ],
  "structuredContent": {
    "namespace": "nogoo9",
    "mode": "cluster"
  }
}
```

### `check_permissions`
Interrogates the Kubernetes API using `SelfSubjectAccessReview` to check active RBAC permissions and outputs a report showing which MCP tools are enabled or disabled.

* **Inputs:** None
* **Example Call:**
```json
{}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "--- RBAC PERMISSIONS ---\nRESOURCE\tVERB\tALLOWED\npods\tcreate\t✔ YES\n..."
    }
  ],
  "structuredContent": {
    "mode": "cluster",
    "namespace": "nogoo9",
    "enabledTools": ["list_pods", "get_pod", "spawn_workspace"],
    "disabledTools": ["list_namespaces"],
    "permissions": {
      "pods": { "create": true, "list": true, "delete": true },
      "namespaces": { "list": false }
    }
  }
}
```

### `get_capabilities`
Returns active enabled tools, `managedOnly` safety state, authentication configuration, caller admin status, and server version (`content[0].text` is formatted JSON matching `structuredContent`).

* **Inputs:** None
* **Example Call:**
```json
{}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "{\n  \"enabledTools\": [\"list_pods\", \"spawn_workspace\"],\n  \"managedOnly\": true,\n  \"authEnabled\": true,\n  \"isAdmin\": true,\n  \"version\": \"0.19.0\"\n}"
    }
  ],
  "structuredContent": {
    "enabledTools": ["list_pods", "spawn_workspace"],
    "managedOnly": true,
    "authEnabled": true,
    "isAdmin": true,
    "version": "0.19.0"
  }
}
```

---

## Pod Management Tools

### `list_pods`
Lists pods matching optional selectors.

* **Inputs:**
  * `namespace` (optional string): Target namespace.
  * `labelSelector` (optional string): Comma-separated query (e.g. `app=dev,tier=frontend`).
  * `fieldSelector` (optional string): Comma-separated query (e.g. `status.phase=Running`).
  * `limit` (optional number): Maximum results to return.
* **Example Call:**
```json
{
  "namespace": "nogoo9",
  "labelSelector": "nogoo9/type=workspace"
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "NAME\tPHASE\tREADY\tRESTARTS\tPOD-IP\tNODE\nws-guest-session1\tRunning\t1/1\t0\t10.42.0.45\tk3d-node-0"
    }
  ],
  "structuredContent": {
    "pods": [
      {
        "name": "ws-guest-session1",
        "namespace": "nogoo9",
        "phase": "Running",
        "ready": 1,
        "total": 1,
        "restarts": 0,
        "podIP": "10.42.0.45",
        "node": "k3d-node-0",
        "labels": { "nogoo9/type": "workspace" },
        "annotations": {}
      }
    ],
    "unmanagedCount": 4
  }
}
```

### `get_pod`
Fetch the complete Kubernetes API JSON payload of a specific pod.

* **Inputs:**
  * `name` (string): Name of the pod.
  * `namespace` (optional string): Target namespace.
* **Example Call:**
```json
{
  "name": "ws-guest-session1",
  "namespace": "nogoo9"
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "{ \"apiVersion\": \"v1\", \"kind\": \"Pod\", ... }"
    }
  ],
  "structuredContent": {
    "pod": {
      "metadata": { "name": "ws-guest-session1", "namespace": "nogoo9" },
      "spec": { "containers": [...] },
      "status": { "phase": "Running" }
    }
  }
}
```

### `create_pod`
Create a brand new pod with direct container/volume specifications.

* **Inputs:**
  * `name` (string): Name of the pod.
  * `namespace` (optional string): Target namespace.
  * `containers` (array of Container specs): Core container definitions (image, command, volume mounts).
  * `volumes` (optional array of Volume specs): Backing volume storage definitions.
  * `restartPolicy` (optional string): e.g., `Always`, `OnFailure`, `Never`.
* **Example Call:**
```json
{
  "name": "temp-alpine-worker",
  "namespace": "nogoo9",
  "containers": [
    {
      "name": "worker",
      "image": "alpine:latest",
      "command": ["sleep", "3600"]
    }
  ],
  "restartPolicy": "Never"
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "Created pod temp-alpine-worker in namespace nogoo9"
    }
  ],
  "structuredContent": {
    "name": "temp-alpine-worker",
    "namespace": "nogoo9"
  }
}
```

### `patch_pod`
Applies a Strategic Merge Patch to modify metadata, labels, annotations, or container limits of a pod.

* **Inputs:**
  * `name` (string): Name of the pod.
  * `namespace` (optional string): Target namespace.
  * `patch` (object): Strategic Merge JSON payload.
* **Example Call:**
```json
{
  "name": "temp-alpine-worker",
  "namespace": "nogoo9",
  "patch": {
    "metadata": {
      "labels": {
        "mcp-patched": "true"
      }
    }
  }
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "Patched pod temp-alpine-worker (resourceVersion: 832941)"
    }
  ],
  "structuredContent": {
    "name": "temp-alpine-worker",
    "namespace": "nogoo9",
    "resourceVersion": "832941"
  }
}
```

### `delete_pod`
Terminates a running pod.

* **Inputs:**
  * `name` (string): Name of the pod.
  * `namespace` (optional string): Target namespace.
  * `gracePeriodSeconds` (optional number): Termination wait time (0 for immediate deletion).
* **Example Call:**
```json
{
  "name": "temp-alpine-worker",
  "namespace": "nogoo9",
  "gracePeriodSeconds": 0
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "Deleted pod temp-alpine-worker from namespace nogoo9"
    }
  ],
  "structuredContent": {
    "name": "temp-alpine-worker",
    "namespace": "nogoo9"
  }
}
```

### `get_pod_logs`
Retrieve stdout/stderr logs from a specific container.

* **Inputs:**
  * `name` (string): Name of the pod.
  * `namespace` (optional string): Target namespace.
  * `container` (optional string): Container name (defaults to `"agent"` if present on the pod, otherwise the first container).
  * `tailLines` (optional number): Retrieve only the last N log lines.
  * `sinceSeconds` (optional number): Logs from the last N seconds.
  * `limitBytes` (optional number): Maximum bytes of log output to return (positive integer).
  * `timestamps` (optional boolean): Include RFC3339 timestamps.
  * `previous` (optional boolean): Retrieve logs of the previous crashed instance.
* **Example Call:**
```json
{
  "name": "ws-guest-session1",
  "namespace": "nogoo9",
  "container": "workspace",
  "tailLines": 5
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "Starting server...\nListening on port 8080\nDatabase connection active\n"
    }
  ],
  "structuredContent": {
    "logs": "Starting server...\nListening on port 8080\nDatabase connection active\n"
  }
}
```

### `list_namespaces`
Lists namespaces where the active credentials have access to list pods.

* **Inputs:** None
* **Example Call:**
```json
{}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "NAME\ndefault\nnogoo9\nkube-system"
    }
  ],
  "structuredContent": {
    "namespaces": ["default", "nogoo9", "kube-system"]
  }
}
```

### `list_registry_images`
Queries the configured local/private registry (`REGISTRY_URL`) for available container images.

* **Inputs:**
  * `repository` (optional string): Prefix filter.
* **Example Call:**
```json
{
  "repository": "nogoo9"
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "localhost:5001/nogoo9/mcp-server:latest\nlocalhost:5001/nogoo9/workspace-node:latest"
    }
  ],
  "structuredContent": {
    "images": [
      "localhost:5001/nogoo9/mcp-server:latest",
      "localhost:5001/nogoo9/workspace-node:latest"
    ],
    "registry": "localhost:5001"
  }
}
```

---

## Pod Template Tools

### `list_templates`
Discovers and lists reusable pod templates by merging Kubernetes ConfigMaps (`nogoo9/pod-template=true`), local filesystem templates (`TEMPLATES_DIR`), and built-in templates (`templates/`).

* **Inputs:**
  * `namespace` (optional string): Target namespace.
* **Example Call:**
```json
{
  "namespace": "nogoo9"
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "dev-node-template\tNode.js 22 sandbox with git integrations"
    }
  ],
  "structuredContent": {
    "templates": [
      {
        "name": "dev-node-template",
        "namespace": "nogoo9",
        "description": "Node.js 22 sandbox with git integrations",
        "tag": "v1.0",
        "version": "1.0.0",
        "requiredContext": [],
        "workspacePath": "/",
        "workspaceType": "http",
        "apis": [],
        "isLocal": false,
        "userSub": "alice",
        "allowedRoles": [],
        "allowedScopes": []
      }
    ]
  }
}
```

### `get_template`
Retrieve full metadata (`{ metadata, spec }`) and parsed extension fields stored in a ConfigMap, local, or built-in template.

* **Inputs:**
  * `name` (string): Template name.
  * `namespace` (optional string): Target namespace.
* **Example Call:**
```json
{
  "name": "dev-node-template",
  "namespace": "nogoo9"
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "{ \"metadata\": { \"name\": \"dev-node-template\", \"namespace\": \"nogoo9\", \"labels\": {}, \"annotations\": {} }, \"spec\": { \"containers\": [...] } }"
    }
  ],
  "structuredContent": {
    "name": "dev-node-template",
    "namespace": "nogoo9",
    "description": "Node.js 22 sandbox with git integrations",
    "tag": "v1.0",
    "version": "1.0.0",
    "labels": {},
    "annotations": {},
    "requiredContext": [],
    "workspacePath": "/",
    "workspaceType": "http",
    "apis": [],
    "allowedRoles": [],
    "allowedScopes": [],
    "spec": {
      "containers": [
        {
          "name": "workspace",
          "image": "node:22-alpine",
          "command": ["sleep", "infinity"]
        }
      ]
    }
  }
}
```

### `create_template`
Create a new template stored as a Kubernetes ConfigMap (`nogoo9/user-sub` stamped automatically; fails if shadowing an existing local/built-in template name).

* **Inputs:**
  * `name` (string): Template name.
  * `namespace` (optional string): Target namespace.
  * `description` (optional string): Short description.
  * `tag` (optional string): Tag classification.
  * `labels` (optional object): ConfigMap/template labels (`app` / `nogoo9/*` reserved labels rejected/sanitized).
  * `annotations` (optional object): Template annotations (`nogoo9/iam-role-arn`, `nogoo9/workspace-auth-mode`, and `nogoo9/api.*.visibility` require admin privileges).
  * `spec` (PodSpecSchema object): Kubernetes PodSpec object definition.
* **Example Call:**
```json
{
  "name": "lightweight-alpine",
  "namespace": "nogoo9",
  "description": "Simple Alpine shell template",
  "tag": "infra",
  "spec": {
    "containers": [
      {
        "name": "main",
        "image": "alpine:latest",
        "command": ["sleep", "infinity"]
      }
    ]
  }
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "Created template lightweight-alpine"
    }
  ],
  "structuredContent": {
    "name": "lightweight-alpine",
    "namespace": "nogoo9"
  }
}
```

### `update_template`
Modifies labels, annotations, or the Pod spec of an existing template ConfigMap.

* **Inputs:**
  * `name` (string): Template name.
  * `namespace` (optional string): Target namespace.
  * `description` (optional string): Update description.
  * `tag` (optional string): Update tag.
  * `labels` (optional object): Replacement/updated ConfigMap labels.
  * `annotations` (optional object): Replacement/updated template annotations (security-sensitive keys restricted to admin callers).
  * `spec` (optional PodSpecSchema object): Replaces spec if provided.
* **Example Call:**
```json
{
  "name": "lightweight-alpine",
  "namespace": "nogoo9",
  "tag": "v1.1"
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "Updated template lightweight-alpine"
    }
  ],
  "structuredContent": {
    "name": "lightweight-alpine",
    "namespace": "nogoo9"
  }
}
```

### `delete_template`
Deletes a template ConfigMap.

* **Inputs:**
  * `name` (string): Template name.
  * `namespace` (optional string): Target namespace.
* **Example Call:**
```json
{
  "name": "lightweight-alpine",
  "namespace": "nogoo9"
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "Deleted template lightweight-alpine"
    }
  ],
  "structuredContent": {
    "name": "lightweight-alpine",
    "namespace": "nogoo9"
  }
}
```

### `create_pod_from_template`
Spawn a regular pod by copying a template ConfigMap and applying overrides.

* **Inputs:**
  * `templateRef` (string): Reference in formats `pod-template://ns/name`, `ns/name`, or `name`.
  * `name` (string): Target pod name.
  * `namespace` (optional string): Target namespace.
  * `containerOverrides` (optional array of container overrides): Override images, environment variables, commands, or resources.
  * `topLevelOverrides` (optional object): Pod-level parameter overrides.
* **Example Call:**
```json
{
  "templateRef": "dev-node-template",
  "name": "my-custom-node-pod",
  "namespace": "nogoo9",
  "containerOverrides": [
    {
      "name": "workspace",
      "env": [
        {
          "name": "PROJECT_PATH",
          "value": "/workspace/custom"
        }
      ]
    }
  ]
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "Created pod my-custom-node-pod in namespace nogoo9"
    }
  ],
  "structuredContent": {
    "name": "my-custom-node-pod",
    "namespace": "nogoo9"
  }
}
```

---

## Agent Workspace (Spawner) Tools

### `list_workspaces`
Lists active agent workspace pods (pods matching label `nogoo9/type=workspace`). Enforces caller isolation from verified `AsyncLocalStorage` context if `AUTH_ENABLED=true`.

* **Inputs:**
  * `namespace` (optional string): Target namespace.
  * `jwtPayload` (optional object): Legacy/optional decoded JWT field (strictly ignored when `AUTH_ENABLED=true`; used only in explicit test/non-HTTP harnesses).
* **Example Call:**
```json
{
  "namespace": "nogoo9"
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "ID\tNAME\tSTATUS\nsession45\tws-guest-session45\tRunning"
    }
  ],
  "structuredContent": {
    "workspaces": [
      {
        "id": "session45",
        "name": "ws-guest-session45",
        "status": "Running"
      }
    ]
  }
}
```

### `get_workspace`
Fetches complete status, pod IP, preview metadata, ports, and annotations for a single workspace (`content[0].text` is formatted JSON matching `structuredContent`).

* **Inputs:**
  * `id` (string): Workspace ID (`^[a-zA-Z0-9_-]{1,63}$`).
  * `namespace` (optional string): Target namespace.
  * `jwtPayload` (optional object): Optional legacy field (strictly ignored when `AUTH_ENABLED=true`).
* **Example Call:**
```json
{
  "id": "session45",
  "namespace": "nogoo9"
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "{\n  \"id\": \"session45\",\n  \"name\": \"ws-guest-session45\",\n  \"status\": \"Running\",\n  \"podIP\": \"10.42.0.45\"\n}"
    }
  ],
  "structuredContent": {
    "id": "session45",
    "name": "ws-guest-session45",
    "status": "Running",
    "podIP": "10.42.0.45",
    "port": "8080",
    "workspacePath": "/README.md",
    "workspaceType": "markdown",
    "previewPath": "/README.md",
    "previewType": "markdown",
    "userSub": "guest",
    "annotations": {
      "nogoo9/workspace-path": "/README.md",
      "nogoo9/workspace-type": "markdown",
      "nogoo9/workspace-port": "8080"
    }
  }
}
```

### `spawn_workspace`
Spawns an isolated workspace pod from a template or inline declaration, validates `MAX_WORKSPACES_PER_USER`, template `allowed-roles`/`allowed-scopes`, and non-admin PodSpec/label guardrails, applies spawner annotations, and provisions IAM ServiceAccounts if configured.

* **Inputs:**
  * `id` (string): Unique agent workspace identifier (`^[a-zA-Z0-9_-]{1,63}$`).
  * `templateRef` (optional string): Template name (ConfigMap, local `TEMPLATES_DIR`, or built-in).
  * `name` (optional string): Human-friendly workspace display name (`nogoo9/workspace-name`).
  * `spec` (optional PodSpec): Inline container/volume specifications (if `templateRef` omitted).
  * `annotations` (optional object): Inline lifecycle annotations.
  * `labels` (optional object): Additional pod labels (reserved `app` / `nogoo9/*` keys rejected).
  * `containerOverrides` (optional array): Per-container image/command/args/env/resources overrides.
  * `topLevelOverrides` (optional object): Top-level PodSpec/metadata overrides (privileged fields and reserved labels rejected for non-admins).
  * `namespace` (optional string): Target namespace.
  * `userSub` (optional string): Target owner subject override (**admin-only**).
  * `context` (optional object): Key-value pairs satisfying `nogoo9/required-context` variable placeholders.
  * `jwtPayload` (optional object): Optional legacy field (strictly ignored when `AUTH_ENABLED=true`).
* **Example Call:**
```json
{
  "id": "session45",
  "templateRef": "dev-node-template",
  "namespace": "nogoo9",
  "context": {
    "GIT_REPO_URL": "https://github.com/myorg/workspace-project.git",
    "GITHUB_TOKEN": "ghp_securetoken"
  }
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "Successfully spawned workspace session45 (Pod: ws-guest-session45 in namespace nogoo9)"
    }
  ],
  "structuredContent": {
    "id": "session45",
    "status": "spawned",
    "podName": "ws-guest-session45",
    "namespace": "nogoo9"
  }
}
```

### `stop_workspace`
Initiates a graceful cleanup and termination of the target workspace pod, triggering any registered `preStop` hooks and deleting auto-provisioned `-sa` ServiceAccounts when present.

* **Inputs:**
  * `id` (string): Workspace ID to terminate.
  * `namespace` (optional string): Target namespace.
  * `jwtPayload` (optional object): Optional legacy field (strictly ignored when `AUTH_ENABLED=true`).
* **Example Call:**
```json
{
  "id": "session45",
  "namespace": "nogoo9"
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "Stopped workspace session45"
    }
  ],
  "structuredContent": {
    "id": "session45",
    "status": "stopped"
  }
}
```

### `get_workspace_events`
Returns sorted Kubernetes event logs and status transitions for a specific workspace (`content[0].text` is JSON matching `structuredContent.events`).

* **Inputs:**
  * `id` (string): Workspace ID.
  * `namespace` (optional string): Target namespace.
  * `jwtPayload` (optional object): Optional legacy field (strictly ignored when `AUTH_ENABLED=true`).
* **Example Call:**
```json
{
  "id": "session45"
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "[\n  {\n    \"type\": \"Normal\",\n    \"reason\": \"Scheduled\",\n    \"message\": \"Pod assigned to node k3d-nogoo-dev-server-0\",\n    \"timestamp\": \"2026-12-15T12:00:00Z\",\n    \"podName\": \"ws-guest-session45\"\n  }\n]"
    }
  ],
  "structuredContent": {
    "events": [
      {
        "type": "Normal",
        "reason": "Scheduled",
        "message": "Pod assigned to node k3d-nogoo-dev-server-0",
        "timestamp": "2026-12-15T12:00:00Z",
        "podName": "ws-guest-session45"
      }
    ]
  }
}
```

### `upgrade_workspace`
Triggers a non-blocking background template version upgrade for a target workspace (recreate + 404 poll for PVCs; side-by-side swap for stateless specs). Enforces owner isolation, `verifyTemplateAccessOrThrow()`, and `assertSafeNonAdminPodSpec()`.

* **Inputs:**
  * `id` (string): Target workspace ID.
  * `namespace` (optional string): Target namespace.
  * `jwtPayload` (optional object): Optional legacy field (strictly ignored when `AUTH_ENABLED=true`).
* **Example Call:**
```json
{
  "id": "session45"
}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "Successfully upgraded workspace session45 (Pod: ws-guest-session45-up-a2f5c1)"
    }
  ],
  "structuredContent": {
    "id": "session45",
    "status": "upgrading",
    "podName": "ws-guest-session45-up-a2f5c1"
  }
}
```

### `upgrade_all_workspaces`
Initiates non-blocking background template version upgrades for all outdated workspaces in the target namespace while preserving each workspace's original owner (`nogoo9/user-sub`). **Requires administrator privileges (`nogoo9:admin` scope AND `admin` role, or membership in `AUTH_ADMIN_USERS`).**

* **Inputs:**
  * `namespace` (optional string): Target namespace.
  * `jwtPayload` (optional object): Optional legacy field (strictly ignored when `AUTH_ENABLED=true`).
* **Example Call:**
```json
{}
```
* **Example Response:**
```json
{
  "content": [
    {
      "type": "text",
      "text": "Upgraded 2 workspaces. Failed 0 upgrades."
    }
  ],
  "structuredContent": {
    "upgraded": ["session45", "session46"],
    "failed": [],
    "upgradedPods": [
      { "id": "session45", "podName": "ws-guest-session45-up-a2f5c1" },
      { "id": "session46", "podName": "ws-user2-session46-up-91b3e2" }
    ]
  }
}
```

---

## MCP Resources

In addition to the 24 tools above, the server registers two MCP resources:

* **`pod-template://{namespace}/{name}`** (`src/mcp/templates/index.ts`): Resolves and returns the formatted template specification and metadata for a ConfigMap, local, or built-in pod template.
* **`ui://nogoo9/app`** (`src/ui/index.ts`): Serves the bundled self-contained React Pod Manager MCP App HTML payload with `window.__NOCR_BASE_URL__` and OAuth configuration injected.
