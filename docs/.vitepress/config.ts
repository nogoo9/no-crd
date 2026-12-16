import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type DefaultTheme, defineConfig } from "vitepress";
import { withMermaid } from "vitepress-plugin-mermaid";

const loadTypedocSidebar = (): DefaultTheme.SidebarItem[] => {
	const sidebarPath = path.resolve(
		path.dirname(fileURLToPath(import.meta.url)),
		"../api/typedoc-sidebar.json",
	);
	if (!fs.existsSync(sidebarPath)) {
		return [];
	}
	try {
		return JSON.parse(fs.readFileSync(sidebarPath, "utf-8"));
	} catch {
		return [];
	}
};

const typedocSidebar = loadTypedocSidebar();

const getBaseUrl = () => {
	let base = process.env.BASE_URL || "/no-crd/";
	if (!base.startsWith("/")) {
		base = `/${base}`;
	}
	if (!base.endsWith("/")) {
		base = `${base}/`;
	}
	return base;
};

export default withMermaid(
	defineConfig({
		title: "nogoo9",
		base: getBaseUrl(),
		description:
			"Agent-driven, on-demand pod orchestration in Kubernetes without CRDs",
		themeConfig: {
			logo: "/logo.png",
			nav: [
				{ text: "Home", link: "/" },
				{ text: "Guide", link: "/getting-started" },
				{ text: "Wiki", link: "/wiki/" },
				{ text: "What's New", link: "/whats-new" },
				{ text: "Decisions", link: "/decisions/" },
				{ text: "API Reference", link: "/api/" },
			],
			sidebar: {
				"/": [
					{
						text: "Getting Started",
						items: [
							{ text: "What is no-crd?", link: "/getting-started" },
							{ text: "Setup Cheatsheet", link: "/setup-cheatsheet" },
							{ text: "What's New", link: "/whats-new" },
						],
					},
					{
						text: "Deep Wiki Knowledge Base",
						collapsed: false,
						items: [
							{ text: "Wiki Overview", link: "/wiki/" },
							{
								text: "Architecture Overview",
								link: "/wiki/architecture-overview",
							},
							{
								text: "Zero-CRD Pod Lifecycle",
								link: "/wiki/zero-crd-pod-lifecycle",
							},
							{
								text: "Auth & Security Model",
								link: "/wiki/auth-and-security-model",
							},
							{
								text: "Routing Proxy & Tunneling",
								link: "/wiki/routing-proxy-and-tunneling",
							},
							{
								text: "Peer Discovery & HA",
								link: "/wiki/peer-discovery-and-ha",
							},
							{
								text: "MCP Tool Engine & Schemas",
								link: "/wiki/mcp-tool-engine-and-schemas",
							},
							{
								text: "UI & Client Integration",
								link: "/wiki/ui-and-mcp-client-integration",
							},
						],
					},
					{
						text: "Track A: AI Agent & MCP Users",
						collapsed: false,
						items: [
							{ text: "MCP Client Setup", link: "/mcp/guide" },
							{ text: "MCP Tools Reference", link: "/mcp/tools" },
							{
								text: "System Prompts & Agent Rules",
								link: "/mcp/agent-instructions",
							},
						],
					},
					{
						text: "Track B: Platform & Service Deployers",
						collapsed: false,
						items: [
							{
								text: "Architecture & System Design",
								link: "/deploy/architecture",
							},
							{
								text: "Cluster RBAC & Permissions",
								link: "/deploy/rbac-permissions",
							},
							{
								text: "Configuration & Env Variables",
								link: "/deploy/configuration",
							},
							{ text: "SSO & OIDC Integration", link: "/deploy/sso-identity" },
							{
								text: "Templates & Workspace Customization",
								link: "/deploy/workspace-customization",
							},
							{
								text: "Upgrades & Template Versioning",
								link: "/deploy/workspace-upgrades",
							},
							{
								text: "Dashboard Themes & Branding",
								link: "/deploy/themes-branding",
							},
							{
								text: "Auth & Security Hardening Spec",
								link: "/designs/auth-security-hardening",
							},
							{ text: "CI/CD & Security Scanning", link: "/gha-security" },
						],
					},
					{
						text: "Track C: SDK & Code Contributors",
						collapsed: false,
						items: [
							{
								text: "Programmatic TypeScript SDK",
								link: "/developer/programmatic-sdk",
							},
							{
								text: "Local Sandbox (k3d & Keycloak)",
								link: "/developer/local-sandbox",
							},
							{
								text: "Isomorphic Cross-Runtime Design",
								link: "/developer/cross-runtime-design",
							},
							{
								text: "Contributing & TDD Workflow",
								link: "/developer/contributing",
							},
						],
					},
					{
						text: "Architecture Decisions",
						items: [
							{
								text: "Overview",
								link: "/decisions/",
							},
							{
								text: "ADR-001: Support YAML and JSON for Pod Template Files",
								link: "/decisions/ADR-001-template-file-format",
							},
							{
								text: "ADR-002: Stateless Signed Session Cookies for Proxy Auth",
								link: "/decisions/ADR-002-stateless-session-cookies",
							},
							{
								text: "ADR-003: Peer Discovery for Session Key Sharing",
								link: "/decisions/ADR-003-peer-discovery-session-key",
							},
							{
								text: "ADR-004: Three-Source Theme Merge with Built-In Fallback",
								link: "/decisions/ADR-004-three-source-theme-merge",
							},
							{
								text: "ADR-005: Session Cookie Coverage for All Endpoints",
								link: "/decisions/ADR-005-ui-proactive-oidc-refresh",
							},
							{
								text: "ADR-006: Packaged UI Asset and Built-in Resource Resolution",
								link: "/decisions/ADR-006-packaged-ui-asset-resolution",
							},
							{
								text: "ADR-007: Schema-Driven Configuration & Unified Annotation Keys",
								link: "/decisions/ADR-007-schema-driven-configuration",
							},
							{
								text: "ADR-008: Managed-Only Pod Access Control",
								link: "/decisions/ADR-008-managed-only-pod-access-control",
							},
							{
								text: "ADR-009: Eager MCP Server Initialization with K8s Health Check",
								link: "/decisions/ADR-009-eager-startup-health-check",
							},
							{
								text: "ADR-010: Graceful ConfigMap Template Fallback",
								link: "/decisions/ADR-010-graceful-configmap-template-fallback",
							},
							{
								text: "ADR-011: UI BASE_URL Contract and Cookie Path Consistency",
								link: "/decisions/ADR-011-ui-base-url-and-cookie-path-consistency",
							},
							{
								text: "ADR-012: Per-Session McpServer Factory Pattern",
								link: "/decisions/ADR-012-per-session-mcp-server-factory",
							},
							{
								text: "ADR-013: Workspace App Authorization Support",
								link: "/decisions/ADR-013-workspace-app-authorization",
							},
							{
								text: "ADR-014: Hardened Administrator Access with Scope and Role Mapping",
								link: "/decisions/ADR-014-admin-access-hardening-and-role-mapping",
							},
							{
								text: "ADR-015: Workspace View Consolidation, Safe Template Upgrades, and STDIO Auth Bypass",
								link: "/decisions/ADR-015-workspace-view-consolidation-and-template-upgrades",
							},
							{
								text: "ADR-016: Session Cookie Reconstitution Compatibility with Custom JSONPaths",
								link: "/decisions/ADR-016-session-cookie-custom-jsonpath-compatibility",
							},
							{
								text: "ADR-017: Unauthenticated Workspace Redirection Recovery",
								link: "/decisions/ADR-017-unauthenticated-workspace-redirection-recovery",
							},
							{
								text: "ADR-018: Workspace Owner Association and Server Metadata Reporting",
								link: "/decisions/ADR-018-workspace-ownership-and-version-metadata",
							},
							{
								text: "ADR-019: Split-Network OIDC Issuer Alignment and Path-Scoped Cookie Routing",
								link: "/decisions/ADR-019-split-network-oidc-issuer-and-cookie-path-alignment",
							},
							{
								text: "ADR-020: Fine-Grained Role Permissions, Template Creator Tracking, and Workspace API Visibility",
								link: "/decisions/ADR-020-fine-grained-roles-template-ownership-and-api-visibility",
							},
							{
								text: "ADR-021: Workspace API Annotations and Routing Proxy Visibility Controls",
								link: "/decisions/ADR-021-workspace-api-annotations-and-visibility-controls",
							},
							{
								text: "ADR-022: Session Key Dependent Health Check Readiness",
								link: "/decisions/ADR-022-session-key-health-readiness",
							},
							{
								text: "ADR-023: Dynamic Cookie TTL Alignment, Stale Cookie Cleanup, and Singleflight Refresh Token Rotation Safety",
								link: "/decisions/ADR-023-refresh-token-lifecycle-and-rotation-safety",
							},
							{
								text: "ADR-024: Non-blocking Workspace Template Upgrade & Multi-User Authorization",
								link: "/decisions/ADR-024-non-blocking-workspace-template-upgrade",
							},
							{
								text: "ADR-025: Request Context Propagation over JSON-RPC via AsyncLocalStorage",
								link: "/decisions/ADR-025-async-local-storage-mcp-request-context",
							},
							{
								text: "ADR-026: Non-Admin Workspace Concurrency Limits",
								link: "/decisions/ADR-026-non-admin-workspace-concurrency-limits",
							},
							{
								text: "ADR-027: Template Role and Scope Authorization Annotations",
								link: "/decisions/ADR-027-template-role-and-scope-authorization-annotations",
							},
							{
								text: "ADR-028: WebSocket Binary Frame Integrity and Socket Parser Detachment",
								link: "/decisions/ADR-028-websocket-binary-frame-integrity-and-socket-parser-detachment",
							},
							{
								text: "ADR-029: Cross-Runtime WebSocket Proxying and End-to-End Testing Boundary",
								link: "/decisions/ADR-029-cross-runtime-websocket-proxying-and-e2e-testing-boundary",
							},
							{
								text: "ADR-030: UI Profile Submenu Actions and Manual Sync Controls",
								link: "/decisions/ADR-030-ui-profile-submenu-actions-and-manual-sync-controls",
							},
							{
								text: "ADR-031: Fail-Closed Identity Validation, K8s-Label Subject Enforcement, and Non-Admin Pod Guardrails",
								link: "/decisions/ADR-031-fail-closed-identity-validation-and-pod-guardrails",
							},
							{
								text: "ADR-032: Unified HTTP/WebSocket Proxy Kernel, Trust-Boundary Scrubbing, and Session Isolation",
								link: "/decisions/ADR-032-unified-proxy-trust-boundary-and-session-isolation",
							},
						],
					},
				],
				"/api/":
					typedocSidebar.length > 0
						? typedocSidebar
						: [{ text: "API Reference", link: "/api/" }],
			},
			socialLinks: [
				{ icon: "github", link: "https://github.com/nogoo9/no-crd" },
				{ icon: "npm", link: "https://www.npmjs.com/package/@nogoo9/no-crd" },
			],
		},
	}),
);
