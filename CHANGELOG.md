# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.19.0] — 2026-12-16

### Security
- **BFF Cookie TTL Clamping & Refresh Rotation Resilience (#33)**: Clamped `nocr_token` and `nocr_refresh` cookie `Max-Age` with `min()` against configured ceilings (`PROXY_TOKEN_COOKIE_TTL` and `PROXY_REFRESH_COOKIE_TTL`), scoped `nocr_sess` and `nocr_refresh` paths to `${basePrefix}/` ([ADR-011](docs/decisions/ADR-011-ui-base-url-and-cookie-path-consistency.md), [ADR-019](docs/decisions/ADR-019-split-network-oidc-issuer-and-cookie-path-alignment.md)), added a SHA-256 keyed singleflight 5s grace cache, stopped clearing `nocr_refresh` on transient IdP 5xx/timeouts, and authorized `/_auth/refresh` and WebSocket upgrades before consuming single-use refresh tokens.
- **Claimless-JWT & MCP Session Isolation**: Reset verified `jwtPayload` when `extractUserIdentity` fails so tokens missing the configured subject claim reject cleanly (`401`), bound stateful `/mcp` sessions to `ownerSub` (`403` cross-user isolation), failed closed when `AUTH_ENABLED=true` lacks `ownerSub`, and exempted `no-auth` workspaces from all upstream identity/JWT header injection ([ADR-013](docs/decisions/ADR-013-workspace-app-authorization.md)).
- **`INTERNAL_PORT` Session-Key Isolation & Fail-Closed Readiness**: Moved peer session-key exchange onto dedicated `INTERNAL_PORT` (`3001` default) with sibling pod CIDR/IP verification, removing Kubernetes `secrets` RBAC from cluster deployments ([ADR-003](docs/decisions/ADR-003-peer-discovery-session-key.md)); bound the public HTTP listener before background key resolution so `/healthz` actively serves `503` until ready ([ADR-022](docs/decisions/ADR-022-session-key-health-readiness.md)); and fixed simultaneous cold-start `Ready=False` peer election deadlocks.
- **Template, Spawner, & Pod Privilege Boundaries**: Enforced `verifyTemplateAccessOrThrow()` (`ADR-027` strict `isAdminUser` bypass) across `create_pod_from_template` and `upgrade_workspace`, blocked non-admin `hostNetwork`/`hostPID`/`hostIPC`/`hostPath`/`privileged`/`serviceAccountName` and security-sensitive `nogoo9/*` annotations (`nogoo9/iam-role-arn`, `nogoo9/workspace-auth-mode`, etc.), blocked reserved `app`/`nogoo9/*` label smuggling and local template shadowing, prevented pre-auth local template enumeration, and restricted `MODE=namespaced` template lookups to `DEFAULT_NAMESPACE`.
- **Proxy, Static, & `TRUST_PROXY` Hardening**: Validated forwarding headers via Fastify-resolved peer trust and `net.BlockList` CIDR checks (including `ws-proxy.ts` and `handleWebRequest()`), stripped `?token=` before OAuth login redirects, enforced fail-closed workspace API `visibility` and `405 Method Not Allowed` boundaries, sanitized upstream `502`/`504` errors and stripped upstream `nocr_*` `Set-Cookie` headers, denied static dotfiles, fixed `/docs/` multi-pass traversal checks, and closed CodeQL (`#1`, `#5`, `#7`, `#8`, `#36`, `#46`) and OpenSSF supply-chain alerts (pinned digests, workflow `permissions`, `.github/dependabot.yml`).

### Added
- **CLI Version & Flag Enhancements**: Added `-v` / `--version` output (`APP_VERSION`), `--flag=value` syntax, explicit boolean `false` overrides (e.g. `--managed-only false`), `-c` permission-check flag propagation, and strict numeric/port validation.
- **MCP `DELETE /mcp` & Stateless Lifecycle**: Added `DELETE /mcp` session termination with `ownerSub` verification, `404` responses for unknown `mcp-session-id` headers, session idle TTL pruning/capacity caps, and clean teardown of stateless `McpServer`/`Transport` pairs.
- **Minimal-Mock Behavioral Test Harness & Node.js WS E2E**: Added runtime-neutral `src/test-utils/` (`FakeK8s`, `FakeOidc`, `McpTestHarness`) and `scripts/test-e2e-ws-node.ts` (`bun run test:e2e-ws`) running real WebSocket `WS-1`–`WS-6` E2E tests under Node.js with zero skips.

### Fixed
- **Kubernetes v1.4 `ApiException` Handling**: Extracted `.code`/`.body` alongside `.response`, handled connectivity `err.cause` (`503`), made `provisionServiceAccount` `409` idempotent, and fixed `getAccessibleNamespaces` `403` handling.
- **RBAC Permission Cache & Subresource Checks**: Scoped RBAC caching by `(namespace, mode)` with a 5-minute TTL, avoided caching transient SSAR errors, fixed `pods/log` (`subresource: "log"`), and updated `REQUIRED_PERMISSIONS`.
- **Three-Source Theme Merge ([ADR-004](docs/decisions/ADR-004-three-source-theme-merge.md))**: Removed premature return after ConfigMap scanning, deduplicated IDs, enabled overriding `default.css`, and prevented `EISDIR` errors on theme directories.
- **Non-Blocking Workspace Upgrades & Reconciliation**: Fixed RWO PVC recreate upgrades to delete and await `404` on the old pod before spawning the replacement, added synchronous per-workspace upgrade locking, fixed missing `creationTimestamp` sorting, cleaned up `>2` orphan pods non-mutatingly, fast-failed `ImagePullBackOff`, and scanned all accessible namespaces at startup in `cluster` mode.
- **HTTP/WS Proxy & Web UI**: Fixed `ws-proxy.ts` double `head` write and `BASE_URL` unmatched upgrade hangs, allowed `host` header `workspace-port` inline, fixed Web UI no-`refresh_token` redirect loops (`mintGatewaySession` + `nocr_has_refresh`), fixed `401` token recovery & uninitialized toasts, switched `WorkspaceCard` `stats` polling to `Authorization: Bearer`, omitted `allow-same-origin` on `no-auth` and file preview iframes, fixed `"500ms"` polling and `"guest"` workspace visibility, corrected `CreateTemplateModal` annotation keys, and fixed Windows POSIX link handling in `scripts/update-docs.ts`.

### Changed
- **Test Consolidation**: Consolidated and rewrote mock-heavy `k8s`, `mcp`, `server`, `ui`, `cli`, and `k3d` E2E suites onto `FakeK8s`, `FakeOidc`, `McpTestHarness`, and ephemeral HTTP/WS servers, reducing test mock hits from 163 across 28 files to 3 `Date.now` spies in 1 file while raising Bun test coverage to 402 passing tests (plus 6 Node.js WS E2E tests).

## [0.18.0] — 2026-08-13

### Added
- **WebSocket Binary Frame Integrity & Socket Parser Detachment**: Fixed binary frame corruption for `ttyd` web terminal sandboxes and VNC desktops by piping raw `Buffer` chunks directly. Detached Node's internal HTTP parser (`socket.parser = null`) on upgrade requests to eliminate `1006 Connection ended` parser errors. See [ADR-028](docs/decisions/ADR-028-websocket-binary-frame-integrity-and-socket-parser-detachment.md).
- **Cross-Runtime Real Client WebSocket Test Suite**: Added `src/server/ws-e2e.test.ts` to test real `WebSocket` client connections against the BFF proxy (`tty` subprotocol negotiation, binary frame echoing, and `BASE_URL` routing). Documented Bun `node:http` upgrade socket write limitations (`test.skipIf(isBun)`). See [ADR-029](docs/decisions/ADR-029-cross-runtime-websocket-proxying-and-e2e-testing-boundary.md).
- **UI Profile Submenu Actions & Manual Sync Controls**: Moved the Auto-Relogin toggle into the profile dropdown submenu and added a prominent manual refresh button (`[ 🔄 Sync ]`) with active loading state indicators. See [ADR-030](docs/decisions/ADR-030-ui-profile-submenu-actions-and-manual-sync-controls.md).

## [0.17.0] — 2026-07-31

### Added

- **Non-Admin Workspace Concurrency Limits (`MAX_WORKSPACES_PER_USER`)**: Introduced `--max-workspaces-per-user` CLI option and `MAX_WORKSPACES_PER_USER` environment variable setting (defaults to `0` for unlimited). Limits the maximum number of concurrent active workspaces a non-admin user can own. Administrators bypass quota limits. See [ADR-026](docs/decisions/ADR-026-non-admin-workspace-concurrency-limits.md).
- **Template Role & Scope Authorization Annotations (`nogoo9/allowed-roles` & `nogoo9/allowed-scopes`)**: Added template annotations to restrict workspace creation from specific pod templates to users possessing required OIDC roles or scopes. Evaluates using strict AND logic. Administrators bypass template annotations. See [ADR-027](docs/decisions/ADR-027-template-role-and-scope-authorization-annotations.md).
- **Template Discovery Metadata**: Extended `list_templates` and `get_template` tool outputs to expose `allowedRoles` and `allowedScopes` metadata arrays for UI clients.
- **E2E Test Suite for Limits and Templates**: Added `scripts/test-e2e-workspace-limits-and-templates.ts` to test quota limits, admin quota bypass, template authorization annotations, and resource cleanup.

## [0.16.0] — 2026-07-28

### Added

- **Admin User Whitelist (`AUTH_ADMIN_USERS`)**: Added support for an `AUTH_ADMIN_USERS` environment variable specifying a comma-separated list of user subject IDs (`sub`). Authenticated callers matching the whitelist bypass OIDC client scope and role claim checks to gain administrator privileges (`isAdmin = true`). Note: This is an administrative workaround for unmapped IdP scopes.

## [0.15.0] — 2026-07-28

### Added

- **Deep Wiki Knowledge Base & Strategy**: Created 8 comprehensive Deep Wiki articles under `docs/wiki/` and established `/generate-deep-wiki` strategy workflow for automated codebase auditing, architecture diagramming, and VitePress navigation updates.
- **Automatic ADR Discovery**: Added dynamic ADR auto-discovery (`syncAdrs()`) to `scripts/update-docs.ts` to automatically register new Architecture Decision Records in `docs/.vitepress/config.ts` on build.
- **Repeatable Documentation Accuracy Audit**: Created `/audit-docs-accuracy` workflow to systematically audit tool parameters, configuration tables, pod annotations, and state machine flowcharts against codebase truth.
- **Import Boundary & Path Alias Envariant**: Added `bun run lint` (`scripts/check-imports.ts`) to format, commit, and pre-push quality gates, enforcing project path alias (`~/`) invariants across `src/` modules.

### Changed

- **Server Subsystem Modularization**: Refactored `src/server/` into decoupled modules (`sse.ts`, `auth-singleflight.ts`, `routes/proxy-auth.ts`, `routes/proxy.ts`), improving code readability and maintainability.

## [0.14.0] — 2026-07-28

### Added

- **Multi-User Upgrade Authorization & Access Control**: Enforced strict RBAC permission scoping for template upgrades — `upgrade_all_workspaces` is restricted exclusively to administrators (`Forbidden` for non-admins), while normal users can only upgrade their own workspaces 1-by-1 (`Access Denied` for cross-user non-admin upgrades).
- **Owner Identity & Routing Preservation**: Ensured single and bulk workspace upgrades retain original workspace owner identities (`nogoo9/user-sub`) and URL routing endpoints (`workspacePath`/`previewPath`) across all user and administrator upgrades.
- **AsyncLocalStorage Context Propagation**: Preserved caller JWT identity and role context across `/mcp` HTTP JSON-RPC tool dispatch bounds via `requestContextStore`.
- **Multi-User E2E Upgrade Test Suite**: Expanded E2E validation script (`scripts/test-e2e-upgrade.ts`) to test non-admin rejections, admin cross-user upgrades, owner retention, full upgrade lifecycle completion (old pod termination, upgraded env marker verification), and RWO PVC recreate-style upgrade fallback.

### Security

- **Updated Core Dependencies**: Upgraded direct dependencies (`@fastify/static` to v10.1.2, `@modelcontextprotocol/sdk` to v1.30.0) and patched transitive security advisories (`body-parser`, `vite`, `esbuild`) to achieve a 100% clean security audit.

## [0.13.0] — 2026-07-07

### Added

- **Template Version & Outdated Display in UI**: Added template version indicators and update arrows (e.g. `v1.0.0 → v1.1.0`) on both workspace cards and the console view specs card.
- **Upgrade Failure Display in UI**: Added inline alert boxes on workspace cards and the console specifications panel to show the latest upgrade error annotation (`nogoo9/last-upgrade-error`).
- **Upgrade Demo Tasks**: Added `moon run mcp:trigger-upgrade-demo` and `moon run mcp:revert-upgrade-demo` tasks to k3d, introducing a 30s `initContainer` delay to easily witness the upgrade transition process.

### Fixed

- **Aligned Workspace Upgrade Status**: Fixed an inconsistency where `get_workspace` bypassed `reconcileUpgradeTransition` and returned the raw first pod, resulting in incorrect status reporting and skipping dynamic reconciliation cleanups during upgrade.

## [0.12.0] — 2026-07-06

### Added

- **Non-Blocking Workspace Template Upgrades** ([ADR-024](docs/decisions/ADR-024-non-blocking-workspace-template-upgrade.md)): Implemented asynchronous background upgrade processing for running workspaces, allowing long-running workspace migrations to run without client-side timeouts.
- **RWO Volume Recreate Fallback**: Automatically fallback to recreate-style upgrades when PersistentVolumeClaims (PVCs) use `ReadWriteOnce` mode, preventing multi-pod mounting conflicts.
- **Upgrade Failure Logs**: Added a `nogoo9/last-upgrade-error` annotation to preserve detailed logs on the old pod if a background upgrade fails.
- **Upgrades Documentation**: Added a dedicated VitePress guide for workspace upgrades and template versioning.

### Changed

- **Spawner Module Consolidation**: Refactored and incorporated spawner entry point (`src/mcp/spawner.ts` -> `src/mcp/spawner/index.ts`) and test files into the `spawner` sub-package directory.
- **Simplified Handler Architecture**: Modularized handler code in `src/mcp/spawner/handlers.ts` to delegate to extracted helper modules in `helpers.ts`.

### Security

- **CVE Mitigation & Package Hardening**: Upgraded nested dependencies (`dompurify`, `form-data`, `undici`) to secure versions via overrides/resolutions.

## [0.11.1] — 2026-06-14

### Fixed

- **Cookie TTL Alignment**: `nocr_token` cookie `Max-Age` is now derived from the JWT `exp` claim and `nocr_refresh` from the IdP's `refresh_expires_in` field, preventing stale cookies from outliving their tokens. Configurable fallbacks via `PROXY_TOKEN_COOKIE_TTL` and `PROXY_REFRESH_COOKIE_TTL`.
- **Stale Refresh Cookie Cleanup**: When the IdP rejects an expired refresh token (`invalid_grant`), the gateway immediately clears the `nocr_refresh` cookie to prevent repeated futile round-trips.
- **Refresh Token Rotation Safety**: Added singleflight deduplication to `performTokenRefresh` — concurrent requests for the same refresh token share a single IdP round-trip, preventing race conditions with strict refresh token rotation.

## [0.11.0] — 2026-06-12

### Added

- **Health Check Dependent on Session Key Resolution** ([ADR-022](docs/decisions/ADR-022-session-key-health-readiness.md)): Blocked gateway healthcheck readiness endpoints (`/healthz` and `/mcp/healthz`) until the shared session signing key is successfully negotiated and available in the pod. Unresolved keys return a `503 Service Unavailable` error, preventing traffic routing by Kubernetes to uninitialized replicas.
- **Proxy Keep-Alive Configuration**: Added a runtime config variable `PROXY_KEEP_ALIVE` (defaults to `true`) and attached a keep-alive `http.Agent` to the routing proxy when active to reduce TCP handshake overhead for downstream workspace resources.
- **Peer Discovery Integration & Verification Script**: Created an E2E validation script (`scripts/e2e-peer-discovery.sh`) to test multi-replica leader/follower negotiation, validating that replicas simultaneously negotiate and share the exact same session key.

### Changed

- **Startup Sequence Documentation**: Updated user guides and getting-started tutorials with a comprehensive Mermaid sequence diagram mapping the pod's boot, leader selection, fallback file negotiation, and readiness health-check validation.

## [0.10.0] — 2026-06-12

### Added

- **Fine-Grained Permissions & Scope Checks** ([ADR-020](docs/decisions/ADR-020-fine-grained-roles-template-ownership-and-api-visibility.md)): Refactored the authorization engine to support granular permissions checking. Promoted standard Readers (`viewer` role) to allow starting and stopping their own sandboxes, while Writers (`user` role) can additionally create and edit templates. Bypassed scope validation for credentials that completely lack a scope claim.
- **Template Creator Tracking & Immutability** ([ADR-020](docs/decisions/ADR-020-fine-grained-roles-template-ownership-and-api-visibility.md)): Stamped all dynamic ConfigMap templates with the creator's user subject (`nogoo9/user-sub`). Standard users can only update or delete templates created by them, while local filesystem-loaded templates are made fully immutable and protected against updates or deletions.
- **Workspace API Routing & Visibility Annotations** ([ADR-021](docs/decisions/ADR-021-workspace-api-annotations-and-visibility-controls.md)): Created a dedicated specification for dynamic workspace sub-API annotations. Added support for `scope:<scope_name>` and `role:<role_name>` visibility checks, allowing developers to restrict access to subpaths to callers possessing specific OIDC scopes or roles.
- **UI Workspace & Template Permissions Adaptation** ([ADR-020](docs/decisions/ADR-020-fine-grained-roles-template-ownership-and-api-visibility.md)): Enhanced the React dashboard to display creator metadata, conditionally enable template deletion (trash icon) and workspace stop/upgrade actions according to the authenticated user's permissions and roles.

### Fixed

- **Admin Visibility Check Fix**: Fixed a bug where the `allowed` status was not assigned in the proxy authentication handler (`auth.ts`) and WebSocket upgrade proxy (`ws-proxy.ts`) when API visibility was set to `"admin"`, resolving access issues for administrator accounts on restricted endpoints (such as `stats` or `last_activity`).

## [0.9.0] — 2026-06-11

### Added

- **Interactive Popup SSO Renewal & Session Expiry Warnings** ([ADR-019](docs/decisions/ADR-019-split-network-oidc-issuer-and-cookie-path-alignment.md)): Added a session expiration banner warning standard users when their token is about to expire, launching a user-initiated SSO renewal flow in a popup window.
- **Auto/Manual Refresh Dashboard Control**: Added a segmented control in the dashboard toolbar to switch between automated 5-second data polling and manual refresh, persisting the setting in `localStorage`.
- **Maximize & Reload Control for Inline Workspaces**: Added toolbar controls to maximize/restore the size of the inline preview workspace modal and reload the iframe target.
- **Cat-Themed Favicon Packaging**: Embedded a custom vector cat SVG favicon via base64 inline URL into HTML templates, ensuring zero external asset dependencies and packaging it directly inside the NPM package and Docker image assets.
- **Official Fastify Rate Limiting Plugin Integration**: Replaced the custom in-memory rate limiting implementation with the official `@fastify/rate-limit` plugin, protecting sensitive authentication endpoints (`/route/:workspaceId/_auth/token`, `/route/:workspaceId/_auth/authorize`, and `/route/:workspaceId/_auth/refresh`) with a fully parameterizable rate-limiting policy (`RATE_LIMIT_MAX` and `RATE_LIMIT_WINDOW`) and proxy-aware IP resolution.

### Fixed

- **Keycloak Hostname and Path Mismatch** ([ADR-019](docs/decisions/ADR-019-split-network-oidc-issuer-and-cookie-path-alignment.md)): Configured `KC_HOSTNAME` to `http://localhost:8080/auth` in `keycloak.yaml` to ensure Keycloak generates and validates the same token issuer URL (`http://localhost:8080/auth/realms/nogoo9`) for both external frontend login flows and internal backend-to-backend token refresh requests.
- **Dynamic Path-Scoped Cookie Routing** ([ADR-019](docs/decisions/ADR-019-split-network-oidc-issuer-and-cookie-path-alignment.md)): Scoped OIDC session and authorization cookies to dynamic base URLs (`Path=/nocr/`) under dynamic subpath routers, preventing token resolution and refresh routing conflicts.


## [0.8.1] — 2026-06-10

### Added

- **NPM and GitHub Links & Dynamic Version Reporting** ([ADR-018](docs/decisions/ADR-018-workspace-ownership-and-version-metadata.md)): Replaced the basic dashboard footer with a premium-designed responsive footer featuring hover-animated SVG links to the npm package and GitHub repository. Added a version badge (`no-crd v0.8.1`) that displays the server capabilities version dynamically.
- **SystemInfoModal Backend Metadata** ([ADR-018](docs/decisions/ADR-018-workspace-ownership-and-version-metadata.md)): Included the `@nogoo9/no-crd` backend version card inside the System Metadata info modal, dynamically fetched from the new `version` capability field.
- **Unauthenticated Workspace Redirection Recovery** ([ADR-017](docs/decisions/ADR-017-unauthenticated-workspace-redirection-recovery.md)): Preserved the post-login destination URL securely in `sessionStorage` to recover deep link navigation states when returning from OIDC PKCE redirect challenges.
- **`nogoo9/api.<api-name>.refresh` Annotation**: Registered and documented the API refresh frequency annotation pattern in `src/config/annotations.ts` to support configurable stats and activity refresh rates, automatically synchronizing documentation tables.

### Fixed

- **Workspace Owner Association & Spawn Schema Mismatch** ([ADR-018](docs/decisions/ADR-018-workspace-ownership-and-version-metadata.md)): Aligned the spawner frontend parameter mapping from `targetUserSub` to `userSub` to resolve spawner validation errors and guarantee that spawned pods are labeled with the correct user subject on creation.
- **Admin Layout Duplication** ([ADR-018](docs/decisions/ADR-018-workspace-ownership-and-version-metadata.md)): Partitioned workspace lists for administrator sessions so that admin-owned sandboxes appear in "My Workspace Sandboxes" while other users' sandboxes appear in "Shared/Other Sandboxes", preventing duplication on the dashboard page.
- **Session Cookie Custom JSONPaths** ([ADR-016](docs/decisions/ADR-016-session-cookie-custom-jsonpath-compatibility.md)): Fixed custom OIDC role mapping issues by properly reconstituting session cookies when using custom `subJsonPath` and `rolesJsonPath` claims.


## [0.8.0] — 2026-06-09

### Added

- **Consolidated Workspace Views & Template Upgrades** ([ADR-015](docs/decisions/ADR-015-workspace-view-consolidation-and-template-upgrades.md)): Grouped active workspaces on the dashboard by their respective pod templates and added a dynamic, dashed "Spawn Template" card button to launch new sandboxes. Supports templates without active workspaces, collapsing/expanding groups, and persisting collapsed state in `localStorage`. Relocated the template registration trigger to the main header toolbar.
- **Workspace Upgrade Operations**: Added tool support for upgrading workspaces to the latest version of their respective template. Upgrades delete the current pod and start a new one, preserving the state in persistent volumes (PVs). Added an "Upgrade All Outdated" button that processes all outdated workspaces in parallel.
- **Workspace Auth Modes**: Added `WORKSPACE_AUTH_MODE` configuration mapping supporting four modes: `inject-headers` (inject OIDC headers to downstream proxy), `same-origin` (redirect workspace to `/oauth/token` same-origin endpoint), `token-api` (expose token endpoint at `/_auth/token`), and `no-auth` (bypass authorization checks for routing proxy entirely).
- **Default Auth Mode and Bypasses**: When `AUTH_ENABLED` is true, the `inject-headers` auth mode is enabled by default for all workspaces regardless of whether the annotation is provided. Added detailed annotations mapping documentation.

### Fixed

- **Collapsible Template Group Toggle Bubbling**: Resolved Caret toggles triggering collapse events twice due to bubbling up to the header click container.
- **Card Button Layout & Styling**: Removed all button borders and shadows within cards, replacing them with flat styling and terracotta hover indicators. Segregated developer utility actions (Logs, Events, Spec, Preview) on the left and the Stop action on the right in a responsive split footer layout.

## [0.7.0] — 2026-06-07

### Added

- **Hardened Admin Access and Role Mapping** ([ADR-014](docs/decisions/ADR-014-admin-access-hardening-and-role-mapping.md)): Implemented a secure authentication model where admin actions require both the admin role (`AUTH_ADMIN_ROLE`) and the admin scope (`AUTH_REQUIRED_ADMIN_SCOPE`, default `"nogoo9:admin"`). Introduced an admin scope hierarchy that lets the admin scope satisfy standard read/write scope requirements.
- **Scope Bypass for Scope-less Credentials**: Permitted credentials that do not contain a scope claim to bypass scope validation, maintaining backward compatibility for role-only authorization configurations.
- **Proxy Token-to-Cookie Bootstrapping**: Implemented dynamic query-parameter-based JWT verification in the reverse routing proxy, which automatically sets a path-scoped, secure session cookie (`nocr_token`) on first access to enable seamless workspace subresource loading.
- **Direct Workspace SSO Redirection**: Added automatic SSO challenge redirecting when direct workspace URLs are loaded without active authorization. Users are routed to the dashboard to login and then returned transparently to their workspace.
- **Ada Space Minimalist UI Realignment**: Revamped the UI to clean up double-borders and optimize spacing. Integrated new tools: comfort/compact layout density toggle, grid/list workspaces layout toggle, and local dashboard search filter.
- **Direct OAuth Endpoint Config**: Added server support for direct URL parameters (`OAUTH_AUTHORIZATION_URL`, `OAUTH_TOKEN_URL`, `OAUTH_END_SESSION_URL`) as alternatives to dynamic OIDC discovery lookup.
- **Husky & Nano-staged Pre-commit Hooks**: Integrated automated code-quality hooks to enforce Biome check and type verification before committing code.

### Fixed

- **Workspace Header Overlap Bug**: Resolved a bug where desktop grid containers crushed the workspace card header, causing the status badge to overlap the monitor icon on small screens. Now uses flexible wrapping layouts.
- **Keycloak Offline Role Assignments**: Updated Keycloak realm configs and E2E test scripts to support the new admin scopes and offline access rules.
- **VitePress Docs Refactoring**: Corrected Mermaid syntax errors, updated permissions mappings, and consolidated documentation guides.

## [0.6.0] — 2026-06-03

### Added

- **Proxy-Level Transparent Token Refresh**: Implemented a transparent, proxy-level OIDC token refresh flow in the BFF gateway. The gateway now automatically intercepts requests with expired JWT access tokens, exchanges the HttpOnly secure session refresh token for a new pair of access/refresh tokens, and updates the client cookies and session in-flight without interrupting the user.
- **OIDC Scopes Parameterization**: Parameterized the OIDC scopes requested by the frontend login flow via the `OAUTH_SCOPES` server environment variable (defaulting to `"openid profile email offline_access"`).

### Fixed

- **Keycloak Offline Access Role Mapping**: Explicitly added the `offline_access` role to the local dev realm configuration and assigned it to the default test users (`readuser`, `writeuser`, `adminuser`) to prevent `400 Bad Request` token exchange failures during OIDC PKCE flow.

## [0.5.6] — 2026-05-30

### Fixed

- **Built-in Local Fallback Templates**: Dynamically attach the `nogoo9/pod-template` label in the local template parser so that fallback workspaces automatically inherit the template discovery label without modifying the YAML files.

## [0.5.5] — 2026-05-30

### Fixed

- **Template Label Merging**: Fixed a bug where metadata labels defined in templates (both ConfigMap templates and local templates) were not merged into the spawned workspace pod's labels.
- **Dynamic Init volume sharing**: Added a new boolean annotation flag `nogoo9/init-share-volumes` (defaulting to `"true"` for backward compatibility). When set to `"false"`, it prevents the dynamically injected init container from inheriting the main container's volume mounts.

## [0.5.4] — 2026-05-30

### Added

- **Configurable UI Branding**: `UI_TITLE` and `UI_SUBTITLE` environment variables allow white-label customization of the dashboard header at runtime.
- **Version Badge & Links in UI**: Dashboard header shows the server version (fetched from `/healthz`) plus GitHub and npm icon links.
- **`/healthz` Version & Branding**: Health endpoint now returns `{ status, version, branding: { title, subtitle } }`.
- **Centralized `APP_VERSION`**: New `src/version.ts` replaces hardcoded version strings in the MCP server constructor and healthz handler.
- **"Powered by nogoo9" Footer**: Subtle footer with GitHub link at the bottom of the dashboard.

### Fixed

- **"Already Connected" on Second Session** ([ADR-012](/decisions/ADR-012-per-session-mcp-server-factory)): The MCP server no longer throws `"already connected transport, call close()"` when a second client session connects. Each session now gets its own `McpServer` instance, following the official MCP SDK factory pattern. The shared `globalMcpServer` singleton has been removed.

## [0.5.3] — 2026-05-29

### Fixed

- **Remove Hardcoded `localhost:3000` Fallback**: The UI HTTP fallback transport no longer tries `http://localhost:3000/mcp` — it only uses the same-origin path derived from `BASE_URL`. This eliminates connection errors and startup delays in production and k3d ingress deployments.
- **Logout Endpoint Missing `basePath`**: The UI logout fetch call now correctly includes the `BASE_URL` prefix, fixing 404 errors when the server is deployed behind a subpath reverse proxy.
- **Infinite Refresh Loop on 401**: The UI no longer calls `window.location.reload()` when the MCP endpoint returns `401 Unauthorized`. Previously, the reload raced with the OIDC `triggerRedirect()`, causing the page to loop endlessly without ever reaching the IdP. The login overlay is now shown instead, allowing the OIDC flow to redirect normally.

## [0.5.2] — 2026-05-29

### Fixed

- **Graceful Error Handling in MCP Tools**: `current_namespace` and `get_capabilities` no longer throw unhandled errors when authentication fails or the K8s API is unreachable — they now return structured `errorResult` responses.
- **Server Startup Resilience**: `createMcpServer` wraps RBAC permission evaluation in a try/catch, allowing the server to boot with diagnostic tools only when the K8s Auth API is temporarily unavailable.

### Added

- **Permission Denial Test Matrix**: 6-scenario test suite covering all RBAC denial combinations (all granted, pods denied, configmaps denied, namespaces denied, all denied, K8s API unreachable) verifying the server always boots and tools are correctly gated.

## [0.5.1] — 2026-05-29


### Fixed

- **Graceful ConfigMap Template Fallback**: `list_templates` and `spawn_workspace` no longer crash when the service account lacks `configmaps` RBAC permissions. They now fall back to local/built-in templates with a warning, instead of returning an error. ([ADR-010](docs/decisions/ADR-010-graceful-configmap-template-fallback.md))
- **Template Read Tools Always Available**: `list_templates` and `get_template` are now unconditionally registered regardless of ConfigMap permissions, ensuring local/built-in templates are always accessible.

## [0.5.0] — 2026-05-29

### Added

- **Managed-Only Pod Access Control**: Pod tools (`list_pods`, `get_pod`, `delete_pod`, `patch_pod`, `get_pod_logs`) now only operate on pods labeled `nogoo9/managed-by=nogoo9-spawner` when `MANAGED_ONLY=true` (default). No one bypasses this — not even admins. ([ADR-008](docs/decisions/ADR-008-managed-only-pod-access-control.md))
- **Unmanaged Pod Count**: `list_pods` reports `unmanagedCount` — the number of pods in the namespace not managed by this server — without leaking details.
- **Auto-Label on Create**: `create_pod` automatically applies the `nogoo9/managed-by=nogoo9-spawner` label to all new pods.
- **Server Capabilities Endpoint**: New `get_capabilities` MCP tool returns `{ enabledTools, managedOnly, authEnabled, isAdmin }` so UI clients can adapt their rendering.
- **Capabilities-Aware UI**: Dashboard buttons (Delete, Stop, Spawn, Logs) are disabled when the corresponding MCP tool is not in the user's `enabledTools` list.
- **Eager MCP Server Initialization**: The HTTP transport now creates the MCP server and evaluates RBAC permissions at startup rather than lazily on the first request. ([ADR-009](docs/decisions/ADR-009-eager-startup-health-check.md))
- **Startup Health Check**: A K8s API connectivity probe (`listPods limit=1`) runs before the MCP server is created, with actionable HINT diagnostics for common deployment failures.

### Fixed

- **Missing `get_capabilities` in enabledTools**: The `get_capabilities` tool was not listed in the always-enabled tools set returned by `evaluatePermissions`.

### Security

- **Managed-only access gate**: Prevents information leakage from unmanaged pods in shared namespaces.

## [0.4.1] — 2026-05-29

### Changed

- **Schema-Driven CLI Wrapper**: Refactored the command-line utility entrypoint to dynamically load parameter types, defaults, and validations directly from active configuration schemas, completely removing hardcoded flags logic.
- **Centralized Keys Map**: Replaced all hardcoded magic strings for Kubernetes labels and annotations with a single, unified reference map `ANNOTATION_KEYS` in `src/config/annotations.ts`.
- **Encapsulated Config Directory**: Moved and consolidated all configuration logic directly inside the `src/config/` directory, removing the redundant `src/config.ts` wrapper file.

### Fixed

- **Registry Validation**: Added missing `mcpName` to `package.json` to satisfy registry schema validation constraints.


## [0.4.0] — 2026-05-29

### Added

- **Local Filesystem Templates**: Pod templates can now be loaded from YAML/JSON files in a local directory (`TEMPLATES_DIR`), in addition to Kubernetes ConfigMaps. Templates support both YAML (default, k8s-native) and JSON with auto-detection. ([ADR-001](docs/decisions/ADR-001-template-file-format.md))
- **Built-In Templates**: 2 default pod templates (`default-agent-workspace`, `workspace-terminal`) are shipped with the npm package and available out of the box. Disable with `BUILTIN_TEMPLATES=false`.
- **Built-In Themes (3-Source Merge)**: 10 CSS themes are bundled with the package. The `/api/themes` endpoint now merges themes from ConfigMap → custom directory → built-in, deduplicated by id. ([ADR-004](docs/decisions/ADR-004-three-source-theme-merge.md))
- **Stateless Session Cookies**: HMAC-SHA256 signed `nocr_sess` cookies with configurable TTL (default 30 min, sliding window) to keep workspace sessions alive independently of JWT lifetime. ([ADR-002](docs/decisions/ADR-002-stateless-session-cookies.md))
- **Peer Discovery for Session Key**: Multi-replica deployments automatically share the session signing key via pod-to-pod discovery using existing RBAC permissions. ([ADR-003](docs/decisions/ADR-003-peer-discovery-session-key.md))
- **Session Cookie Coverage for All Endpoints**: The `nocr_sess` session cookie is now scoped to `Path=/` covering MCP API calls, not just proxy routes. No `refresh_token` is stored client-side. ([ADR-005](docs/decisions/ADR-005-ui-proactive-oidc-refresh.md))
- **Open WebUI Workspace Template**: Replaced browser-based WebContainers guide with a containerized `open-webui` template supporting persistent SQLite data mappings and local k3d registry bootstrap.
- **Workspace ID Auto-Generation in UI**: The spawn modal now automatically generates valid Kubernetes resource IDs, prefixed with a sanitized user OIDC identity from the JWT payload and safely truncated to prevent DNS length issues.
- **Dynamic Context Warnings in Spawn Modal**: Added dynamic validation for required context variables, including a visible warning note to caution users that plain-text secrets will be visible in the pod spec.
- **MCP Server Metadata Description (`server.json`)**: Added a standard `server.json` file to describe server capabilities, parameters, and environment variables for automated registry publishing and CI/CD.

### Changed

- **Proxy Auth Flow**: The routing proxy now checks `nocr_sess` session cookies before falling back to JWT validation, reducing OIDC provider load and improving latency for authenticated requests.
- **Logout Endpoint**: Now clears both `nocr_token` and `nocr_sess` cookies for all active workspace paths.
- **WebSocket Upgrades**: WebSocket upgrade handler now supports session cookie authentication alongside JWT tokens.
- **Server Modularization**: Refactored the monolithic 1,600+ line server file into clean, modular sub-modules (`mcp.ts`, `proxy.ts`, `static.ts`, `themes.ts`, `auth.ts`, `helpers.ts`, `ws-proxy.ts`) to improve codebase readability, test isolation, and maintainability.
- **Packaged UI Asset Resolution**: Corrected compiled JS path resolution for `DIST_DIR` to use `__dirname` instead of `join(__dirname, "..")` and hardened `resolveBuiltinDir` in `src/config.ts` to locate assets under flat directory layouts (like Docker containers).
- **NPM Publish Safety Guard**: Integrated `"prepublishOnly": "bun run build"` in `package.json` to ensure visual frontend assets are always built fresh on release packaging.
- **Directory Layout Restructuring**: Renamed the `deploy/` directory to `kubernetes/manifest/` to align with future Helm charts and package organization.
- **YAML Pod Spec Parser**: Fixed the `spawn_workspace` spec parser to run `parseSpecString` instead of raw `JSON.parse`, enabling YAML templates to load successfully without crashing on non-JSON start characters.

## [0.3.0] — 2026-05-28

### Added

- **`get_workspace` MCP Tool**: Retrieves a workspace's status, IP, ports, active annotations, and file preview metadata.
- **K3d Keycloak Integration**: Added containerized Keycloak realm deployment configuration for local OIDC E2E testing.
- **SSO PKCE UI Client**: Integrated client-side PKCE authorization redirect flow supporting silent login refresh via iframes.
- **Dashboard UI Themes**: Added light/dark/system theme toggles.
- **Obsidian GUI Workspace**: Replaced Razzia with standard Linuxserver Obsidian template with persistent S3 mapping and shared memory limits.
- **Dynamic Template Interpolation**: Added dynamic placeholder substitution (such as `${{workspace_id}}` and `${{workspace}}`) in pod template specs.
- **VitePress Docs Expansion**: Added detailed design documentation for authentication hardening, Keycloak setup, SSO integration, UI guide, and GHA security.

### Changed

- **Authentication Hardening**: Enforced strict per-user tenant isolation on all raw pod tools using label selector filters, alongside administrator role escalation.
- **Proxy Cookie-based Sessions**: Enabled automatic path-scoped session extraction (`nocr_token`) inside the proxy to securely load sub-resources on new tabs.
- **WebSocket Upgrade Runner**: Switched Docker runner base image to Node.js to bypass Bun's async socket upgrade regression, ensuring stable VNC/terminal proxying.
- **GHA Workflows Hardening**: Restructured GitHub Action files to enforce job-level least-privilege permissions, added actionlint, and integrated zizmor SAST scanning.

## [0.2.0] — 2026-05-25

### Added

- **Composable Programmatic SDK**: Refactored entry points to expose clean modular APIs (`spawnWorkspace`, `stopWorkspace`, `listWorkspaces`) that bypass HTTP transport.
- **Experimental JWT Authentication**: Built-in OAuth token validation engine supporting HS256, RS256, ES256, JWKS endpoints, and OAuth 2.0 Token Introspection (RFC 7662).
- **Experimental Workspace Routing Proxy**: Reverse proxy service to route standard HTTP requests to internal pod IPs inside the cluster with owner-label claim verification.
- **RFC 9728 Compliance**: Dynamic discovery metadata endpoint hosted at `/.well-known/oauth-protected-resource`.
- **Advanced Spawner Annotations**: Support for init-containers context validation, EKS IAM role mappings, and pre-stop lifecycle backup hooks.
- **Embedded Dashboard UI**: A bundle of the React Pod Manager app served directly as an MCP application resource.
- **Project Branding**: Added a sleek cat-themed logo icon to the docs and README.

### Changed

- **Security Hardening**: Pinned all GitHub Actions workflows to full-length commit SHAs.

## [0.1.1] — 2026-05-25

### Changed

- Updated `package.json` with standard publishing metadata fields (`homepage`, `repository`, `bugs`, `publishConfig`, `keywords`, `files`).
- Updated `README.md` to point to the published GitHub Pages documentation site.

## [0.1.0] — 2026-05-19

### Added

- **Router** (`apps/router`): HTTP reverse proxy with path-based routing to in-cluster services.
- **MCP Server** (`apps/mcp`): Model Context Protocol server exposing pod lifecycle tools — spawn, stop, list, templates, logs, exec.
- **Shared** (`packages/shared`): Common types (`HealthResponse`, `PodPhase`), label constants, and namespace defaults.
- **Infrastructure** (`infra/k3d`): Local k3d cluster configuration with bootstrap script and Kubernetes manifests.
- **Monorepo tooling**: Moon workspace, Biome linting/formatting, TypeScript project references.
- **AI agent DX**: `.agents/` rules and workflows for format, commit, test, security, bump, and environment setup.
- **CI**: GitHub Actions workflow for lint, typecheck, tests, and build.
- **Kubernetes RBAC Permission Mapping**: Dynamic `SelfSubjectAccessReview` verification checks that enable or disable MCP tools depending on active RBAC capabilities (e.g. `pods`, `configmaps`, `namespaces` verbs). See the full mapping in the [Permissions Documentation](docs/permissions.md) and [What's New](docs/whats-new.md) notes.
