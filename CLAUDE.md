# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Purpose

`nogoo9` is a platform providing agent-driven, on-demand pod orchestration for Kubernetes (k8s/k3s) **without Custom Resource Definitions**. It enables AI agents and APIs to dynamically spin up, route to, and manage ephemeral workloads — similar to JupyterHub or cloud IDE services, but agnostic to actual use cases.

The platform is delivered as:
- **MCP Server** — exposes pod lifecycle tools to AI agents via the Model Context Protocol.

## Commands

```bash
# Install dependencies
bun install

# Type check
bun run typecheck

# Lint formatting + import boundaries & path aliases (`biome check . && bun run scripts/check-imports.ts`)
bun run lint

# Format / auto-fix with Biome
bun run format

# Run dev server on specific runtimes (from source)
bun run dev:bun
bun run dev:deno
bun run dev:node

# Run MCP server on specific runtimes (from built bundle)
bun run run:bun
bun run run:deno
bun run run:node

# Run all unit tests
bun run test
moon run mcp:test

# Build package via Moon (Node target)
moon run mcp:build

# Deploy MCP to local k3d cluster
moon run mcp:deploy
moon run mcp:deploy-wsl
```

## Toolchain & Coding Conventions

- Proto pins Bun (`1.3.11`), Node (`22.14.0`), Deno (`2.1.4`), and Moon (`2.1.3`) via `.prototools`. Run `proto use` to install pinned versions.
- Linting/formatting uses Biome (`biome.json`), not ESLint/Prettier.
- **Path Alias Invariant**: Never use relative parent paths (`../`) in `src/` modules. Always use the project path alias (`~/`) (e.g. `import { foo } from "~/server/helpers.js"`).

## Architecture

### Project layout

```
src/              — MCP server & SDK source (cross-runtime)
src/index.ts      — Programmatic TypeScript SDK barrel
src/server-entry.ts — Main server entrypoint (HTTP, STDIO, both)
src/cli.ts        — Schema-driven CLI wrapper (`nocrd9`)
src/auth/         — Cookie crypto formatting & JWT/K8s-label identity parser
src/config/       — Schema-driven env/CLI config & ANNOTATION_KEYS
src/k8s/          — Kubernetes client, RBAC, session keys, pods, local templates
src/mcp/          — MCP tool implementations & Zod schemas
src/server/       — Fastify HTTP/WS server, proxy kernel, SSE manager, auth, routes
src/ui/           — Embedded React dashboard UI (components & hooks)
src/test-utils/   — Behavioral FakeK8s, FakeOidc, & McpTestHarness fixtures
src/polyfill.ts   — Polyfill file for global environment compatibility
templates/        — Built-in pod template YAML files
themes/           — Built-in CSS themes
deno.json         — Deno import mappings for Node module compatibility
infra/k3d/        — Local k3d cluster setup + k8s manifests
scripts/          — Build, WS E2E, k3d E2E, and documentation sync scripts
```

### Server Subsystem (`src/server/`)

`src/server-entry.ts` is the server entry point — validates auth config, initializes LogTape, selects transport (`http`, `stdio`, or `both`), and boots the server (`src/index.ts` is the programmatic SDK barrel; `src/cli.ts` is the `nocrd9` CLI). `src/server/index.ts` sets up the public Fastify HTTP server (`PORT`), the dedicated peer-discovery internal app (`INTERNAL_PORT`, zero Secrets RBAC), CORS, `TRUST_PROXY`, rate limiting, and SSE/Streamable HTTP session management.

- `src/server/sse.ts` — `McpSessionManager` class tracking stateful MCP sessions (`ownerSub`-bound, max 1000 sessions, 30m idle TTL)
- `src/server/proxy-common.ts` & `src/server/ws-proxy.ts` — Unified HTTP/WebSocket proxy policy & inbound/upstream header/cookie scrubbing kernel
- `src/server/auth-singleflight.ts` — OIDC token refresh deduplication wrapper (SHA-256 keyed with 5s grace cache)
- `src/server/routes/` — Route handlers for `/mcp`/`/logout`/`/auth/set-refresh`/`/permissions`, proxy, `/_auth/*` workspace auth, themes, and docs serving

### MCP Server Engine (`src/mcp/`)

- `src/mcp/server.ts` — MCP server factory, registers all diagnostic, pod, template, and spawner tools
- `src/mcp/spawner/handlers/index.ts` — Workspace spawner tool handlers (`spawn_workspace`, `stop_workspace`, `upgrade_workspace`, etc.)
- `src/mcp/pods/` — Pod lifecycle tools (`list_pods`, `create_pod`, `get_pod_logs`)
- `src/mcp/templates/` — Pod template definitions and resolvers

## Testing

TDD: write unit tests before implementation.

```bash
# Run all unit tests
bun run test
moon run mcp:test

# Run UI & real Node.js WebSocket E2E suites
bun run test:e2e-ui
bun run test:e2e-ws

# Run a specific test suite (using behavioral fixtures in src/test-utils/)
bun test src/mcp/spawner/lifecycle.test.ts
```

Tests live alongside source files as `*.test.ts`.

## Agent Workflows & Rules

Slash-command workflows and always-on rules are defined in `.agents/`. Use these consistently — never bypass them.

### Workflows

| Slash command | File | When to use |
|---|---|---|
| `/format` | `.agents/workflows/format.md` | After **any** code change — `bun run format` + `bun run lint` + `bun run typecheck` |
| `/commit` | `.agents/workflows/commit.md` | When committing — format → lint → typecheck → build check → safety review → generated commit message |
| `/bump` | `.agents/workflows/bump.md` | Version bump — reads commits since last tag, picks semver level, updates `package.json`, CHANGELOG, docs |
| `/test-local` | `.agents/workflows/test-local.md` | Full local gate (no infra) — format, lint, typecheck, unit tests, & Semgrep check |
| `/security` | `.agents/workflows/security.md` | SAST scan via Semgrep on changed files — mandatory before every push |
| `/zizmor` | `.agents/workflows/zizmor.md` | Security scan of GitHub Actions workflows — check for security misconfigurations |
| `/gha-security` | `.agents/workflows/gha-security.md` | Verify SHA-pinned actions and run zizmor on GitHub Actions workflows |
| `/generate-deep-wiki` | `.agents/workflows/generate-deep-wiki.md` | Audit codebase boundaries, schemas, and ADRs to generate or update Deep Wiki documentation |
| `/audit-docs-accuracy` | `.agents/workflows/audit-docs-accuracy.md` | Audit documentation pages against source code, configuration schemas, and test suites |
| `/update-docs` | `.agents/workflows/update-docs.md` | Full docs pipeline: permissions sync → Deep Wiki → accuracy audit → TypeDoc API → VitePress build |
| `/setup-skills` | `.agents/workflows/setup-skills.md` | Install required AI agent skills after cloning (skills are gitignored) |
| `/setup-env` | `.agents/workflows/setup-env.md` | Full environment check — verifies Bun, Node, Moon, Deno, Docker, kubectl, k3d, Git, installs deps |

### Rules (always active)

| Rule file | Trigger | Effect |
|---|---|---|
| `.agents/rules/format.md` | `always_on` | Run `/format` after every code change. Task is not done until `bun run format`, `bun run lint`, and `bun run typecheck` pass. |
| `.agents/rules/pre-push.md` | `always_on` | Before `git push`: run `/test-local` (format → lint → typecheck → tests → `/security`). All must pass. |
| `.agents/rules/code-design.md` | `always_on` | Think before coding, simplicity first, surgical changes, path alias `~/` invariant, goal-driven execution. |
| `.agents/rules/commit.md` | `model_decision` | When user asks to commit/stage, run `/commit` workflow. Subject line $\le 72$ chars. Never use `git commit --no-verify`. |
| `.agents/rules/publishing.md` | `model_decision` | When modifying package configuration, build scripts, or preparing a release/publishing step. |
| `.agents/rules/gha-security.md` | `model_decision` | When modifying `.github/workflows/` files, run `/gha-security` to verify SHA pins and zizmor. |
| `.agents/rules/security.md` | `always_on` | Security scan and bypass regulations. Bypasses require human review. |
| `.agents/rules/mcp-client.md` | `always_on` | Enforce handshake and auth sequencing in UI and MCP clients. |
