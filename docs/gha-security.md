# GitHub Actions & Supply-Chain Security

This document outlines the CI/CD, workflow static analysis, SAST, supply-chain pinning, and OpenSSF Scorecard configuration for `nogoo9/no-crd`.

## Rationale & Tool Selection

Securing GitHub Actions and package releases prevents supply-chain attacks, token exfiltration, and unpinned artifact tampering. Our pipeline pairs:

1. **[actionlint](https://github.com/rhysd/actionlint)** (`v1.7.7`, SHA-256 verified): Validates workflow YAML syntax, triggers, job dependencies, expressions, and shell scripts.
2. **[zizmor](https://github.com/woodruffw/zizmor)** (`zizmor==1.33.1`): Security static analyzer for GitHub Actions detecting template injection, over-permissioned tokens, unpinned actions, cache poisoning, and risky triggers.
3. **[OpenSSF Scorecard](https://github.com/ossf/scorecard)** ([`scorecard.yml`](https://github.com/nogoo9/no-crd/blob/main/.github/workflows/scorecard.yml)) & **[Semgrep SAST](https://github.com/semgrep/semgrep)** ([`semgrep.yml`](https://github.com/nogoo9/no-crd/blob/main/.github/workflows/semgrep.yml)): Continuous repository supply-chain scoring and SARIF security scanning.
4. **npm Provenance & OIDC Publishing** ([`publish.yml`](https://github.com/nogoo9/no-crd/blob/main/.github/workflows/publish.yml)): Uses `npm publish --provenance --access public` and OIDC auth with `id-token: write` for both npm and MCP Registry (`mcp-publisher` `v1.0.0`, SHA-256 verified).

## Security Practices Enforced

- **Minimal Top-Level & Per-Job Permissions**: Workflows declare restrictive top-level permissions (`permissions: contents: read` in `ci.yml`, `docker-publish.yml`, `docs.yml`, `gha-security.yml`, `semgrep.yml`; `permissions: {}` in `publish.yml`; `permissions: read-all` in `scorecard.yml`), granting write scopes (`packages: write`, `pages: write`, `id-token: write`, `security-events: write`) only on specific publishing jobs.
- **Credential-Less Checkouts**: Every `actions/checkout` step enforces `persist-credentials: false`.
- **SHA-Pinned Actions & Checksum-Verified Binaries**: Third-party actions and Docker base images are pinned to immutable commit SHAs / `@sha256:` digests, and downloaded binaries (`actionlint` `v1.7.7`, `mcp-publisher` `v1.0.0`) are verified with `sha256sum -c`.
- **Frozen Installs & Dependabot Cooldowns**: All CI and Docker installs pass `bun install --frozen-lockfile`, and [`.github/dependabot.yml`](https://github.com/nogoo9/no-crd/blob/main/.github/dependabot.yml) schedules weekly updates with a **7-day cooldown** across `npm`, `docker`, and `github-actions`.
- **Input Sanitization**: Never interpolate untrusted event context values (such as <code v-pre>${{ github.event.issue.title }}</code>) directly into shell scripts.

## CI/CD Integration

Workflow linting and zizmor scans are defined in [`.github/workflows/gha-security.yml`](https://github.com/nogoo9/no-crd/blob/main/.github/workflows/gha-security.yml) and run on:
- Pushes to `main` affecting `.github/workflows/**`
- Pull requests targeting `main` affecting `.github/workflows/**`

### Running Locally

```bash
# Run actionlint
actionlint

# Run zizmor (matching CI pin v1.33.1)
pipx run zizmor==1.33.1 .
```
