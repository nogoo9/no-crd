# Workspace Template Upgrades & Versioning

To ensure dynamic workspaces remain up-to-date with template changes (such as updated container images, new port configurations, or revised security settings), `@nogoo9/no-crd` provides a non-blocking background upgrade mechanism.

---

## 🏷️ Template Versioning

Workspace template versions are managed via annotations on the template source definitions.

### How to Version a Template
To define or update a template's version, add or modify the `nogoo9/template-version` annotation on your template ConfigMap or local YAML definition:

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: workspace-nodejs
  labels:
    nogoo9/pod-template: "true"
  annotations:
    nogoo9/template-version: "2.1.0" # [Your Template Version]
    nogoo9/description: "Node.js development environment"
data:
  spec: |
    {
      "containers": [
        {
          "name": "workspace",
          "image": "node:20-alpine",
          ...
        }
      ]
    }
```

### Detection of Outdated Workspaces
1. When a workspace is spawned, the Spawner stamps the template's current version onto the workspace pod's annotations:
   `nogoo9/template-version: "2.1.0"`.
2. The server compares the pod's stamped template version with the latest version available in the active template definition (ConfigMap or local template).
3. If they differ, the workspace is marked as `isOutdated: true` in the output of `list_workspaces` and `get_workspace`, and the `latestTemplateVersion` is exposed to help users/agents trigger upgrades.

---

## 🔄 The Upgrade Process (ADR-024)

When an upgrade is requested for a workspace via the `upgrade_workspace` or `upgrade_all_workspaces` tool, the server initiates a non-blocking background upgrade flow.

```mermaid
flowchart TD
    Start["Upgrade Triggered (RBAC + Lock Validated)"] --> CheckPVC{"Any PVC on old or new spec?"}
    
    CheckPVC -- "Yes (Recreate)" --> DeleteOldRecreate["Delete Old Pod First (Poll 404 up to 10m)"]
    DeleteOldRecreate --> SpawnNewRecreate["Spawn New Upgraded Pod (-up-6hex)"]
    SpawnNewRecreate --> End["Upgrade Finished"]
    
    CheckPVC -- "No (Side-by-Side)" --> SpawnNewSbS["Spawn New Pod (-up-6hex)"]
    SpawnNewSbS --> PollReady{"Ready or Fast-Fail Error?"}
    
    PollReady -- "Yes (Success)" --> DeleteOldSbS["Delete Old Pod"]
    DeleteOldSbS --> End
    
    PollReady -- "ImagePullBackOff / Timeout (10m)" --> AnnotateOld["Annotate Old Pod (nogoo9/last-upgrade-error)"]
    AnnotateOld --> DeleteNewFailed["Delete Failed New Pod"]
    DeleteNewFailed --> End
```

### 1. Non-Blocking In-Flight Execution & Safety Checks
Before scheduling an upgrade, the handler verifies ownership/admin rights, checks `verifyTemplateAccessOrThrow()` against `nogoo9/allowed-roles` / `nogoo9/allowed-scopes`, enforces `assertSafeNonAdminPodSpec()` on the target spec, and acquires an in-flight lock (`inFlightUpgradesByApi`) preventing concurrent upgrades for the same workspace. It returns immediately with status `"upgrading"` and the generated `podName`.

### 2. Upgraded Pod Naming
To avoid collisions during upgrades, the new pod is spawned with a DNS-1123 compliant name preserving up to 10 characters of the original owner's subject plus a 6-character hex suffix (`randomBytes(3)`):
`ws-<ownerPrefix>-<workspace-id>-up-<6hex>` (e.g. `ws-writeuser-my-workspace-up-a2f5c1`, normalized via `toDns1123Label`).

### 3. Volume Lock Fallback (Any-PVC Recreate Mode)
*   **Side-by-Side Upgrades (No PVCs)**: When neither the running pod nor the updated template defines `persistentVolumeClaim` volumes, the Spawner spawns the upgraded pod alongside the old pod and waits for readiness before deleting the old pod, minimizing downtime.
*   **Recreate-Style Upgrades (Any PVC)**: Whenever `persistentVolumeClaim` volumes are present on **either** the existing pod or the new template spec, the Spawner falls back to recreate-style upgrades so volume locks never deadlock: it deletes the old pod, polls `readNamespacedPod` (up to `120 × 5s`) until `404 NotFound` confirms full termination, and then spawns the new pod.

---

## 🔀 Traffic Routing & Cutover

During a side-by-side upgrade, both the old and new pods exist simultaneously. The HTTP proxy and WebSocket proxy handle traffic cutover seamlessly:

*   **Active Routing Target**: `selectActiveWorkspacePod()` (`src/server/proxy-common.ts`) sorts matching workspace pods by `creationTimestamp` descending (newest first) and routes traffic to the **first pod with `status.phase === "Running"` and a valid `status.podIP`** (falling back to the newest pod if none has started yet).
*   **WebSocket Persistence**: Active WebSocket connections (such as terminals) stay connected to the old pod and are only terminated when the old pod is deleted. Once terminated, the client automatically reconnects, routing cleanly to the upgraded new pod.

---

## 📝 Error Logging & Reconciliation

### Upgrade Error Log (Fast-Fail & Timeout)
If the new pod enters `Failed` phase or hits a terminal waiting error (`ImagePullBackOff`, `ErrImagePull`, `InvalidImageName`, `CreateContainerConfigError`, `CreateContainerError`), it **fast-fails immediately** (or times out after 10 minutes):
1.  The upgrade is aborted.
2.  The failed new pod is deleted to free cluster resources.
3.  The detailed failure log is annotated onto the old pod under `nogoo9/last-upgrade-error`:
    ```json
    {
      "metadata": {
        "annotations": {
          "nogoo9/last-upgrade-error": "Upgrade failed at 2026-07-06T15:29:41Z: ErrImagePull: rpc error: code = NotFound desc = failed to pull and unpack image..."
        }
      }
    }
    ```
4.  The old pod remains running and active, preventing user outage.

### Interruption Reconciliation
If the MCP server crashes or restarts during an in-flight upgrade, `reconcileStartupWorkspaces()` (`src/mcp/spawner/upgrade-reconciler.ts`) runs asynchronously on startup across the default namespace and all accessible namespaces (`MODE=cluster`), alongside lazy reconciliation on `list_workspaces`, `get_workspace`, and `upgrade_all_workspaces`. It deletes old pods once upgraded pods are ready and rolls back failed upgrade pods immediately.
