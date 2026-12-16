# Contributing & TDD Workflow

Thank you for contributing! This guide outlines the local development setup, coding conventions, testing workflow, and commit rules.

---

## 🛠️ Prerequisites & Setup

Verify that you have the required toolchain installed:
```bash
bun --version      # 1.3.x
node --version     # ≥ 22.14.0
moon --version     # 2.x
deno --version     # 2.1.4 (pinned in .prototools)
docker --version   # 20+
kubectl version --client
k3d --version
```

Clone the repository and run setup:
```bash
git clone git@github.com:nogoo9/no-crd.git
cd no-crd

# Install pinned toolchain versions via Proto
proto use

# Install dependencies (automatically sets up Husky hooks)
bun install

# Verify the setup
bun run typecheck
bun run test
```

---

## 🔄 Test-Driven Development (TDD)

All logic modifications must be accompanied by tests. We co-locate test files directly alongside their implementation modules (e.g. `src/mcp/spawner/lifecycle.test.ts` and `src/mcp/spawner/upgrade.test.ts` sit alongside `src/mcp/spawner/`), and favor behavioral integration tests over heavy mocks using `src/test-utils/` (`FakeK8s`, `FakeOidc`, `McpTestHarness`).

### Running Tests
```bash
# Run unit tests (excl. scripts/update-docs.test.ts)
bun run test

# Run full Moon unit suite (src/ + scripts/update-docs.test.ts)
moon run mcp:test

# Run a specific test suite
bun test src/mcp/spawner/lifecycle.test.ts

# Run UI & Node.js real-socket WebSocket E2E suites
bun run test:e2e-ui
bun run test:e2e-ws

# Run live k3d cluster E2E suites (requires k3d bootstrap)
moon run mcp:test-e2e-auth
bun run scripts/test-e2e-upgrade.ts
bun run scripts/test-e2e-workspace-limits-and-templates.ts
```

Other local integration scripts: `bun run test:lifecycle`, `bun run test:mcp-cli`.

---

## 🧼 Code Style & Formatting

We use **Biome** for code linting and formatting. Do not use Prettier or ESLint.

```bash
# Biome formatting and auto-fix
bun run format

# Biome checks + path-alias/extension invariant check
bun run lint

# Strict TypeScript typechecking
bun run typecheck

# Sync auto-generated tables in README/deploy docs and VitePress ADR sidebar
bun run update:permissions
```

Formatting (`nano-staged`) and `bun run typecheck` are enforced on `git commit` via `.husky/pre-commit`.

---

## 📝 Commit Conventions

We follow **Conventional Commits**:
```
feat(mcp): add pod template list tool
fix(router): handle missing namespace gracefully
docs: update README quick start section
```

Commit messages are validated on commit (`scripts/validate-commit-msg.ts`). If you are using an AI agent to commit changes, recommend using the `/commit` slash command which automates checks and formats the message.

---

## 🛡️ Pre-Push Checks

Before pushing code, local gates run automatically on `git push` via `.husky/pre-push`:

1. `moon run mcp:test` (All unit tests across `src/` and `scripts/update-docs.test.ts`)
2. Conditional `zizmor .` scan whenever `.github/workflows/` changes

Before pushing, also run `bun run lint`, `bun run typecheck`, `bun run test:e2e-ui`, and `bun run test:e2e-ws` (and CI runs Semgrep via `.github/workflows/semgrep.yml`).
