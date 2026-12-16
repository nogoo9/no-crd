# ADR-003: Peer Discovery for Session Key Sharing

## Status
Accepted

## Date
2026-05-28

## Context
The stateless signed session cookie (ADR-002) requires all proxy replicas to share the same HMAC signing key. In production, operators set `PROXY_SESSION_SECRET` explicitly. However, for zero-config deployments and development, we need an automatic key sharing mechanism.

Constraints:
- The service account may **not** have RBAC permissions for Kubernetes Secrets
- No external infrastructure (Redis, etcd) should be required
- Must work for single-replica, multi-replica, and rolling-restart scenarios
- Should use only permissions the pods already have

## Decision
Implement a **peer discovery** mechanism as step 3 in the key resolution cascade (after k8s Secret attempt, before in-memory fallback).

### How it works
1. When neither env vars (`PROXY_SESSION_SECRET`/`JWT_SECRET`) nor the Kubernetes `Secret` resolve the key, the server binds a dedicated pod-internal Fastify listener (`INTERNAL_PORT`, default `3001`) exposing only `GET /internal/session-key` (omitted from `PORT`, Service, and Ingress)
2. When a new pod starts and needs a key, it uses the existing `listNamespacedPod` RBAC to find sibling controller pods (excluding spawned workspace pods tagged with `nogoo9/type=workspace` or `nogoo9/managed-by=nogoo9-spawner`). The label selector is derived dynamically from the pod's own `app` label or `app.kubernetes.io/name` (falling back to `app=nogoo9-mcp`), preferring `Ready=True` pods and excluding pods in fatal waiting states.
3. Pods are sorted by `creationTimestamp` (then name for deterministic tiebreak). The **oldest active pod** is the leader.
4. Once the oldest controller pod generates a key — or a follower adopts one — it serves `/internal/session-key` on `INTERNAL_PORT` for future peers
5. If this pod is _not_ the oldest, it queries each older peer's pod IP for the key via `GET http://<podIP>:<INTERNAL_PORT>/internal/session-key`
6. If any older peer responds, it adopts that key
7. If no older peer responds, it retries with a configurable delay (`PEER_DISCOVERY_DELAY_MS`, default 500ms) up to a configurable number of attempts (`PEER_DISCOVERY_RETRIES`, default 30)

### Security
- **Dedicated Internal Port**: Bound only on `INTERNAL_PORT` (`3001`), never mounted on the public Fastify app (`PORT`) and excluded from Service/Ingress definitions. Disabled entirely when env or K8s Secret provides the key.
- **Constant-Time Secret Check**: Requires `X-Nogoo9-Internal` matching the active namespace using `crypto.timingSafeEqual`.
- **Proxy Header Rejection**: Rejects requests carrying `Forwarded`, `Via`, `X-Real-IP`, or `X-Forwarded-*` headers (`403`).
- **Active Sibling Controller IP Allowlist**: Verifies the caller's socket IP belongs to an active non-workspace sibling pod (`15s` cache TTL, `2s` miss refresh), blocking workspace pods from querying `INTERNAL_PORT`.

### Convergence
- **Single pod restart**: Queries older peers → adopts existing key → no disruption
- **Full rollout**: All pods restart simultaneously → oldest pod becomes leader → generates new key → others adopt → sessions invalidate (expected on deploy)
- **Scale up**: New pod queries existing older pods → adopts key immediately
- **Leader failure**: If the oldest pod dies, the next-oldest becomes the new leader and generates a key; surviving younger pods adopt it

## Alternatives Considered

### Kubernetes Secret only
- Pros: Standard k8s pattern; persistent across restarts
- Cons: Requires `secrets` RBAC which the service account may not have
- Rejected as sole mechanism: Can't require additional RBAC. Kept as step 2 (best-effort).

### Leader election (Lease-based)
- Pros: Standard k8s pattern; deterministic leader
- Cons: Complex to implement correctly; requires `leases` or `endpoints` RBAC; overkill for sharing a single secret
- Rejected: Over-engineered for the problem. Peer query is simpler and sufficient.

### Redis / external store
- Pros: Battle-tested; works across clusters
- Cons: Adds infrastructure dependency; violates "no external deps" principle
- Rejected: Contradicts the project's "no CRDs, minimal dependencies" philosophy

### Gossip protocol (SWIM, etc.)
- Pros: Decentralized; handles network partitions
- Cons: Complex; requires background membership protocol; overkill
- Rejected: We're sharing a single immutable value, not maintaining cluster state

### In-memory only (no sharing)
- Pros: Simplest possible approach; zero additional code
- Cons: Multi-replica deployments get degraded behavior (sessions only valid on issuing replica)
- Rejected as sole mechanism: Kept as final fallback (step 4), but peer discovery provides a better default for multi-replica.

## Consequences
- No new RBAC permissions required — uses existing pod-listing permission
- Multi-replica deployments get automatic key sharing without explicit configuration
- The internal endpoint runs on an isolated pod-internal listener (`HOST:INTERNAL_PORT`, throwing at boot if `INTERNAL_PORT === PORT`) kept off public ingress ports and Services
- If the leader pod dies and is replaced, the replacement queries surviving peers — seamless recovery
- The 4-step cascade (env → k8s Secret → peer → in-memory) provides progressive fallback
- Dynamic label selector derivation means the feature works with custom deployment names without configuration

## Amendments

| Date | Change |
|------|--------|
| 2026-06-13 | Updated to document the actual deterministic leader-follower election protocol (oldest-pod-wins with creationTimestamp + name tiebreak). Added dynamic label selector derivation from pod's own `app` label. Added configurable retry parameters (`PEER_DISCOVERY_DELAY_MS`, `PEER_DISCOVERY_RETRIES`). Added leader failure convergence scenario. Fixed step numbering to align with ADR-002's corrected 4-step cascade. |
| 2026-12-11 | Isolated `/internal/session-key` onto a dedicated pod-internal listener (`INTERNAL_PORT`, default `3001`) only when env/Secret key resolution is inactive, bound on followers too for leader restarts, excluded spawned workspace pods, added proxy-header rejection (`403`), sibling controller IP verification (`403`), and `timingSafeEqual` namespace validation. |
