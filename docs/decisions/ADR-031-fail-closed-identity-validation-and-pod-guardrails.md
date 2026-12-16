# ADR-031: Fail-Closed Identity Validation, K8s-Label Subject Enforcement, and Non-Admin Pod Guardrails

**Status**: Accepted  
**Date**: 2026-12-16  
**Authors**: Architecture Review  
**Supersedes / Amends**: [ADR-008](./ADR-008-managed-only-pod-access-control.md), [ADR-014](./ADR-014-admin-access-hardening-and-role-mapping.md), [ADR-016](./ADR-016-session-cookie-custom-jsonpath-compatibility.md), [ADR-020](./ADR-020-fine-grained-roles-template-ownership-and-api-visibility.md), [ADR-025](./ADR-025-async-local-storage-mcp-request-context.md)

## Context

Prior iterations introduced configurable JSONPath claims (`AUTH_SUB_JSONPATH`, `AUTH_ROLES_JSONPATH`, `AUTH_SCOPE_JSONPATH`), role/scope authorization, and MCP pod/template management, but left several fail-open or ambiguous edge cases identified during the v0.19.0 security audit (documented in [Auth & Security Hardening Spec](../designs/auth-security-hardening.md)):

1. **JWT algorithm and claim validation**: Mixed-key configurations could accept symmetric `HS256` tokens even when asymmetric JWKS/PEM keys were configured, introspection could pass without explicit `active === true`, and `aud` checks were not consistently applied on refreshed tokens.
2. **Scope fail-open**: Missing `scope`/`scp` claims bypassed `hasRequiredScope()` checks instead of failing closed.
3. **Subject identity impedance mismatch**: Arbitrary OIDC `sub` claims (such as emails or pipes) could either break Kubernetes label queries (`nogoo9/user-sub`) or silently diverge from UI display labels if hashed lossily.
4. **MCP argument spoofing & pod/template privilege escalation**: Tool schemas accepted optional `args.jwtPayload`, `create_pod`/`patch_pod` could be given reserved `app` / `nogoo9/*` labels or annotations, and non-admin callers could pass privileged PodSpec fields or template annotations.

## Decision

We adopt fail-closed identity, authorization, and workload guardrails across the authentication, JWT parsing, and MCP tool layers:

1. **Key-Material-Bound JWT & Introspection Verification (`src/k8s/auth.ts`)**:
   - Explicitly reject `alg: "none"` and unknown algorithms. Only permit `HS256` when `JWT_SECRET` is configured and no asymmetric `JWKS_URI`, `OAUTH_JWKS_URI`, or `JWT_PUBLIC_KEY` is configured.
   - Enforce `exp` and `nbf` claims, configured `iss`, and per-caller `aud` via `validateTokenAudience()` (running per caller outside shared singleflight refresh results).
   - Validate JWKS key metadata (`use === "sig"`, `key_ops` includes `"verify"`, `kty`/`crv`/`alg` compatibility) and require exact `data?.active === true` on RFC 7662 introspection responses.
2. **Fail-Closed Scope Enforcement & Strict Context Propagation (`src/k8s/auth.ts`, `src/mcp/shared.ts`)**:
   - `hasRequiredScope()` returns `false` whenever a required scope is configured and the token has no scopes (`userScopes.length === 0`); operators opt out explicitly only by setting `AUTH_REQUIRED_*_SCOPE=""`. Write scope (`AUTH_REQUIRED_WRITE_SCOPE`) satisfies read checks, and admin satisfies read/write/admin when `strict = false`.
   - `resolveActiveJwt()` strictly ignores caller-supplied `args.jwtPayload` whenever `AUTH_ENABLED=true`, reading only the request-scoped `AsyncLocalStorage` `requestContextStore` populated by verified HTTP auth middleware.
3. **Strict Kubernetes Label-Value Subject Enforcement (`src/auth/jwt-parser.ts`)**:
   - Extracted `AUTH_SUB_JSONPATH` identities must satisfy `K8S_LABEL_VALUE_REGEX` (`^[A-Za-z0-9]([A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$`) rather than being lossily hashed into `nogoo9/user-sub`.
   - Invalid identities throw `InvalidUserIdentityError`, which maps to a non-retriable HTTP `403` (avoiding browser OIDC login redirect loops) while preserving exact `ws.userSub === displayUser` equality in the UI.
   - Pod and ServiceAccount object names are derived cleanly via `toDns1123Label()` (`sha256` suffix when >63 chars).
   - `extractUserRoles()` / `extractUserScopes()` honor canonical `[SESSION_CLAIMS_SYMBOL]` first and avoid silent fallback to `$.roles` / `$.scp` when custom JSONPaths are configured. `jsonpath-plus` runs with `eval: false` and blocks `__proto__`, `constructor`, and `prototype` segments.
4. **Reserved Labels/Annotations & Non-Admin Pod/Template Guardrails (`src/k8s/pods.ts`, `src/k8s/schemas.ts`, `src/mcp/shared.ts`, `src/mcp/templates/index.ts`, `src/mcp/pods/index.ts`)**:
   - Reject caller-supplied `app` or `nogoo9/*` labels (`assertNoReservedPodLabels`), reserved `nogoo9/*` annotations (`assertNoReservedPodAnnotations`), and privileged/escalation PodSpec fields (`hostNetwork`, `hostPID`, `hostIPC`, `serviceAccountName`, `automountServiceAccountToken: true`, `nodeName`, `privileged`, `hostPath`) for non-admin callers across `create_pod`, `patch_pod`, `spawn_workspace`, `create_pod_from_template`, `create_template`, and `update_template`.
   - Enforce template `allowed-roles` / `allowed-scopes` (`verifyTemplateAccessOrThrow`) across `spawn_workspace`, `upgrade_workspace`, and `create_pod_from_template`.

## Consequences

- **Positive**: Eliminates algorithm confusion, scope-omission bypasses, `args.jwtPayload` privilege escalation, tenant label spoofing, and container-escape PodSpec creation by non-admin users.
- **Negative / Operational**: Identity providers configured with email-like `sub` claims must map `AUTH_SUB_JSONPATH` to a Kubernetes-label-safe claim (such as `preferred_username` or a safe user ID claim). Tokens missing configured scope claims are rejected (`403`) unless scopes are explicitly cleared in env config.
