# Zero-CRD Pod Lifecycle & Upgrade State Machine

This article documents how `nogoo9` manages pod creation, container overrides, storage binding, annotation processing, shutdown hooks, concurrency quotas, and non-blocking workspace template upgrades without requiring Kubernetes CRDs ([ADR-024](../decisions/ADR-024-non-blocking-workspace-template-upgrade.md), [ADR-026](../decisions/ADR-026-non-admin-workspace-concurrency-limits.md)).

---

## 🔁 Workspace Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> Idle: Template / Inline Definition
    Idle --> QuotaCheck: spawn_workspace()
    QuotaCheck --> Spawning: Concurrency Limit OK (withUserSpawnLock + MAX_WORKSPACES_PER_USER)
    QuotaCheck --> Rejected: Quota Exceeded (403 Forbidden)
    Spawning --> InitContainer: Inject spawner-init (if nogoo9/init-image + init-command)
    InitContainer --> Running: Main Container Starts (Traffic via HTTP/WS Proxy)
    Running --> PreStopSync: stop_workspace() / Termination
    PreStopSync --> Terminated: preStop Hook / Sidecar Sync Completed
    Terminated --> [*]

    state UpgradeProcess {
        Running --> UpgradeTriggered: upgrade_workspace() / upgrade_all_workspaces()
        UpgradeTriggered --> NonBlockingBackground: Validate RBAC, Lock & PodSpec -> Return "upgrading"
        NonBlockingBackground --> CheckPVC: Any PVC on old or new spec?
        CheckPVC --> SideBySideUpgrade: No PVCs
        CheckPVC --> RecreateUpgrade: Has PersistentVolumeClaim(s)
        RecreateUpgrade --> DeleteOldAndPoll404: Delete Old Pod & Poll readNamespacedPod (up to 120x5s -> 404)
        DeleteOldAndPoll404 --> SpawnNewPod: Create Upgraded Pod (-up-6hex)
        SideBySideUpgrade --> SpawnNewWaitReady: Spawn New Pod -> Wait Ready or Fast-Fail Terminal Error
        SpawnNewWaitReady --> DeleteOldPod: Ready -> Delete Old Pod
        SpawnNewWaitReady --> RollbackAnnotate: ImagePullBackOff / Timeout -> Annotate & Delete Failed New Pod
    }
```

---

## 🔒 Quotas & Concurrency Limits (ADR-026)

Before creating a pod, `spawnWorkspaceHandler` in [`src/mcp/spawner/handlers/index.ts`](https://github.com/nogoo9/no-crd/blob/main/src/mcp/spawner/handlers/index.ts) serializes concurrent requests per owner via `withUserSpawnLock()` and evaluates limits:

1. **Configurable Limit**: Set via `--max-workspaces-per-user` CLI flag or `MAX_WORKSPACES_PER_USER` environment variable (default: unlimited `0`).
2. **Non-Admin Scope**: Quota enforcement applies strictly to non-admin callers (`!isAdminUser`). Administrators bypass concurrency limits.
3. **Active Pod Counting**: Counts non-terminal workspace pods (`status.phase` not `Succeeded`/`Failed`) matching `nogoo9/type=workspace,nogoo9/user-sub=<owner>` in the active namespace — and across **all accessible namespaces** in `MODE=cluster` (deduplicated by `${namespace}/${workspaceId}`).

---

## 🛠️ Pod Spec & Annotation Expansion

When `spawn_workspace` is invoked, `nogoo9` validates `id` against `WORKSPACE_ID_REGEX` (`^[a-zA-Z0-9_-]{1,63}$`) and `userSub` against `K8S_LABEL_VALUE_REGEX` ([`src/auth/jwt-parser.ts`](https://github.com/nogoo9/no-crd/blob/main/src/auth/jwt-parser.ts)), computes a DNS-1123 pod name (`toDns1123Label(\`ws-${userSub}-${id}\`)`), builds the Kubernetes `Pod` object via [`src/k8s/pods.ts`](https://github.com/nogoo9/no-crd/blob/main/src/k8s/pods.ts) and [`src/k8s/annotations.ts`](https://github.com/nogoo9/no-crd/blob/main/src/k8s/annotations.ts) (`applySpawnerAnnotations`), and provisions a `ServiceAccount` if `nogoo9/iam-role-arn` is configured:

1. **Labels (Identity & Access Control)**:
   - `nogoo9/type`: `workspace`
   - `nogoo9/managed-by`: `nogoo9-spawner`
   - `nogoo9/workspace-id`: `<workspaceId>`
   - `nogoo9/user-sub`: `<ownerSubjectId>` (always validated K8s label-safe; defaults to `guest` when `AUTH_ENABLED=false`)
2. **Version & Routing Annotations**:
   - `nogoo9/template-version`: `<version>` (annotation used to detect outdated templates)
   - `nogoo9/template-ref`, `nogoo9/workspace-name`, `nogoo9/workspace-port`, `nogoo9/workspace-path`, `nogoo9/preview-path`, `nogoo9/api.*`
3. **Annotation Expansion Helpers (`src/k8s/annotations.ts`)**:
   - `validateRequiredContext`: Ensures required `nogoo9/required-context` placeholders were supplied in `context` overrides.
   - `injectInitContainer`: Prepends `spawner-init` when `nogoo9/init-image` and `nogoo9/init-command` are set (sharing main container `volumeMounts` unless `nogoo9/init-share-volumes="false"`).
   - `injectPreStopHook`: Attaches lifecycle `preStop` hooks directly on the main container or inside an auxiliary `spawner-sidecar` container (`nogoo9/pre-stop-sidecar-image`), enforcing `terminationGracePeriodSeconds` (default `60`, override `nogoo9/default-grace-period`).

---

## 🚀 Non-Blocking Workspace Upgrades (ADR-024)

Workspace upgrades in [`src/mcp/spawner/upgrade.ts`](https://github.com/nogoo9/no-crd/blob/main/src/mcp/spawner/upgrade.ts) and [`src/mcp/spawner/upgrade-reconciler.ts`](https://github.com/nogoo9/no-crd/blob/main/src/mcp/spawner/upgrade-reconciler.ts) support 1-by-1 user upgrades and admin bulk upgrades (`upgrade_all_workspaces`):

1. **Owner & Annotation Handling**: Original `nogoo9/user-sub`, `nogoo9/workspace-name`, `nogoo9/template-ref`, and non-`nogoo9/*` annotations carry forward, while template `nogoo9/*` routing/API annotations refresh from the new template version. Both `verifyTemplateAccessOrThrow()` and `assertSafeNonAdminPodSpec()` run before creating the upgraded pod (`-up-<6hex>`, owner prefix capped at 10 chars via `toDns1123Label`).
2. **PVC-Aware Recreate vs. Side-by-Side**: Inspects `volumes` on **both** the existing pod spec and new template spec; if **any** `persistentVolumeClaim` is present, deletes the old pod and polls `readNamespacedPod` up to `120 × 5s` until `404 NotFound` before creating the new pod; otherwise creates the new pod first and swaps on readiness.
3. **Immediate Fast-Fail & Reconciliation**: In-flight upgrades are locked per workspace (`inFlightUpgradesByApi`), terminal container errors (`ImagePullBackOff`, `ErrImagePull`, `InvalidImageName`, `CreateContainerConfigError`, `CreateContainerError`, or `Failed` phase) fast-fail immediately, failures annotate `nogoo9/last-upgrade-error` on the original pod (surfaced in `list_workspaces` / `get_workspace`) and delete the failed pod, and `reconcileStartupWorkspaces()` + lazy read reconciliation sweep stale transition states across accessible namespaces. Kubernetes pod lifecycle events remain queryable separately via `get_workspace_events`.
