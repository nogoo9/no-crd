# Leaderless Peer Discovery & High Availability

`nogoo9` achieves High Availability (HA) and multi-replica scalability without external databases (Postgres, Redis, or Etcd) and without requiring Kubernetes Secrets RBAC permissions, via a 5-step session-key cascade ([`src/k8s/session.ts`](https://github.com/nogoo9/no-crd/blob/main/src/k8s/session.ts)) and a dedicated pod-internal listener ([`src/server/index.ts`](https://github.com/nogoo9/no-crd/blob/main/src/server/index.ts), [ADR-003](../decisions/ADR-003-peer-discovery-session-key.md), [ADR-022](../decisions/ADR-022-session-key-health-readiness.md), [ADR-032](../decisions/ADR-032-unified-proxy-trust-boundary-and-session-isolation.md)).

---

## 🤝 5-Step Key Resolution Cascade & `INTERNAL_PORT` Peer Discovery

```mermaid
sequenceDiagram
    autonumber
    participant PodA as Oldest Controller Pod (Leader)
    participant PublicPort as Public Fastify (PORT=3000)
    participant IntPort as Internal Fastify (INTERNAL_PORT=3001)
    participant PodB as Follower Controller Pod

    Note over PodA,PublicPort: Bind public PORT first (/healthz returns 503 until key resolved)
    PodA->>PodA: Step 1: Check PROXY_SESSION_SECRET / Step 2: Check JWT_SECRET
    PodA->>PodA: Step 3: Best-effort K8s Secret "nogoo9-session-key" (403 falls through!)
    alt Key Not Resolved (Zero-Secrets-RBAC Peer Mode)
        PodA->>PodA: Step 4: List sibling controller pods (exclude workspace pods)
        PodA->>PodA: Oldest Ready/Running pod elected leader -> generates 256-bit key
        PodA->>IntPort: onKeyReady() -> Bind HOST:INTERNAL_PORT (GET /internal/session-key)
        PodB->>PodB: Discovers older leader Pod IP via listNamespacedPod
        PodB->>IntPort: GET http://<leaderIP>:3001/internal/session-key (X-Nogoo9-Internal)
        IntPort->>IntPort: Verify no proxy headers + timingSafeEqual namespace + sibling Pod IP allowlist
        IntPort-->>PodB: 200 OK { key }
        PodB->>PodB: Adopt key & bind own INTERNAL_PORT via onKeyReady()
    end
    Note over PodA,PodB: sessionKeyReadyPromise settles -> /healthz returns 200 OK!
```

---

## 🛡️ Architecture & Security Guarantees

1. **Zero Database & Zero Secrets RBAC Required**:
   - Step 1 (`PROXY_SESSION_SECRET`) and Step 2 (`JWT_SECRET`) take top priority for static production keys.
   - Step 3 (`nogoo9-session-key` K8s Secret) uses atomic create + `409 Conflict` read fallback if RBAC permits, and silently falls through on `403 Forbidden`.
   - Step 4 uses only existing `pods:list` permission (`listNamespacedPod`, dynamic label selector from pod's own `app` / `app.kubernetes.io/name`, fallback `app=nogoo9-mcp`) to coordinate directly across controller pods, falling back to Step 5 (in-memory 32-byte hex key) if no peer responds.
2. **Dedicated Pod-Internal Listener (`INTERNAL_PORT`, Default `3001`)**:
   - `GET /internal/session-key` is never mounted on public `PORT` (`3000`), omitted from Kubernetes `Service` and `Ingress` manifests, rejected at boot if `INTERNAL_PORT === PORT`, never started in `stdio` or `handleWebRequest()`, and **not bound at all** when Steps 1–3 resolve the key.
   - Bound via `onKeyReady` on both the leader and every follower after adopting the key, keeping recovery seamless if the leader later restarts.
3. **Three-Layer Endpoint Hardening (`createInternalApp`)**:
   - **Proxy-Header Rejection (`403`)**: Rejects any request carrying `forwarded`, `via`, `x-real-ip`, or `x-forwarded-*` headers.
   - **Namespace Secret Verification (`403`)**: Compares `X-Nogoo9-Internal` against the deployment namespace using `crypto.timingSafeEqual`.
   - **Sibling Controller IP Allowlist (`403`)**: Matches the normalized socket IP (`request.raw.socket.remoteAddress`) against `getActiveSiblingPodIps()` (`15s` cache TTL, `2s` miss-refresh cooldown, excluding workspace pods carrying `nogoo9/type=workspace` or `nogoo9/managed-by=nogoo9-spawner`), returning `503` if the key is not yet resolved or the Kubernetes API is unreachable.
4. **Readiness Probe Gating (ADR-022)**:
   - Public `PORT` binds immediately while `resolveSessionSecretFromEnvOrStore()` / `resolveSessionSecretWithPeers()` resolve asynchronously, so `/healthz` and `/mcp/healthz` return `503` until `getSessionKey()` is populated.
5. **Deterministic Leader Selection & Retry Budget**:
   - Filters non-terminating `Running` controller pods without fatal container waiting errors (preferring `Ready=True` pods), sorted by `creationTimestamp` ascending (with name tie-break).
   - Followers poll older peers with `PEER_DISCOVERY_RETRIES` (default `30`) × `PEER_DISCOVERY_DELAY_MS` (default `500 ms`), handling IPv4 and bracketed IPv6 URLs (`formatPeerUrl`). Any replica can verify HMAC-SHA256 `nocr_sess` cookies and decrypt AES-256-GCM `nocr_refresh` cookies minted by any other replica.
