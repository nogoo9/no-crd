import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CliArgumentError, resolveCliConfig } from "~/cli.js";
import { APP_VERSION } from "~/version.js";

const CLI_PATH = resolve(import.meta.dir, "cli.ts");

function runCliSubprocess(
	args: string[],
	envOverrides: Record<string, string | undefined> = {},
): { exitCode: number; stdout: string; stderr: string } {
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (v !== undefined) env[k] = v;
	}
	for (const [k, v] of Object.entries(envOverrides)) {
		if (v === undefined) {
			delete env[k];
		} else {
			env[k] = v;
		}
	}
	const proc = Bun.spawnSync([process.execPath, "run", CLI_PATH, ...args], {
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		exitCode: proc.exitCode,
		stdout: new TextDecoder().decode(proc.stdout),
		stderr: new TextDecoder().decode(proc.stderr),
	};
}

describe("CLI Argument Resolution & Execution", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	function createTempKubeconfig(): string {
		const dir = mkdtempSync(join(tmpdir(), "nocrd-cli-test-"));
		tempDirs.push(dir);
		const kcPath = join(dir, "kubeconfig");
		writeFileSync(
			kcPath,
			`apiVersion: v1
clusters:
- cluster:
    server: https://127.0.0.1:6443
  name: test-cluster
contexts:
- context:
    cluster: test-cluster
    user: test-user
  name: test-context
current-context: test-context
kind: Config
users:
- name: test-user
  user:
    token: test-token
`,
		);
		return kcPath;
	}

	describe("resolveCliConfig", () => {
		test("supports --flag=value syntax and explicit boolean values alongside bare shorthand", () => {
			const res = resolveCliConfig(
				[
					"bun",
					"cli.ts",
					"--mode=namespaced",
					"--port=8080",
					"--runtime=node",
					"--managed-only",
					"false",
					"--proxy-keep-alive=false",
					"--auth-inject-workspace-jwt",
					"false",
					"--auth-enabled",
					"--namespace=team-a",
				],
				{},
			);

			expect(res.action).toBe("run");
			expect(res.runtime).toBe("node");
			expect(res.env.MODE).toBe("namespaced");
			expect(res.env.PORT).toBe("8080");
			expect(res.env.MANAGED_ONLY).toBe("false");
			expect(res.env.PROXY_KEEP_ALIVE).toBe("false");
			expect(res.env.AUTH_INJECT_WORKSPACE_JWT).toBe("false");
			expect(res.env.AUTH_ENABLED).toBe("true");
			expect(res.env.NAMESPACE).toBe("team-a");
		});

		test("resolves envKeys in priority order (primary beats legacy) and skips empty fallback values", () => {
			const bothSet = resolveCliConfig(["bun", "cli.ts"], {
				NAMESPACE: "primary-ns",
				DEFAULT_NAMESPACE: "legacy-ns",
				CORS_ALLOWED_ORIGIN: "https://primary.example",
				CORS_ORIGIN: "https://legacy.example",
			});
			expect(bothSet.env.NAMESPACE).toBe("primary-ns");
			expect(bothSet.env.CORS_ALLOWED_ORIGIN).toBe("https://primary.example");

			const primaryEmpty = resolveCliConfig(["bun", "cli.ts"], {
				NAMESPACE: "",
				DEFAULT_NAMESPACE: "legacy-ns",
			});
			expect(primaryEmpty.env.NAMESPACE).toBe("legacy-ns");

			// Single-key auth opt-out empty string is preserved
			const authOptOut = resolveCliConfig(["bun", "cli.ts"], {
				AUTH_REQUIRED_READ_SCOPE: "",
			});
			expect(authOptOut.env.AUTH_REQUIRED_READ_SCOPE).toBe("");
		});

		test("rejects invalid numeric, port, boolean, enum, and missing values", () => {
			const invalidCases: string[][] = [
				["--port", ""],
				["--port="],
				["--port", "Infinity"],
				["--port", "NaN"],
				["--port", "3.14"],
				["--port", "0"],
				["--port", "70000"],
				["--internal-port=65536"],
				["--default-workspace-port", "0"],
				["--proxy-timeout", "0"],
				["--cors-max-age", "-1"],
				["--max-workspaces-per-user", "-1"],
				["--mode", "global"],
				["--transport=websocket"],
				["--runtime", "python"],
				["-r=ruby"],
				["--managed-only=maybe"],
				["--unknown-flag"],
				["-c=true"],
				["-v=1"],
				["--port"],
			];

			for (const argvTail of invalidCases) {
				expect(() =>
					resolveCliConfig(["bun", "cli.ts", ...argvTail], {}),
				).toThrow(CliArgumentError);
			}
		});
	});

	describe("Subprocess Execution", () => {
		test("-v and --version print APP_VERSION and exit 0", () => {
			const shortRes = runCliSubprocess(["-v"]);
			expect(shortRes.exitCode).toBe(0);
			expect(shortRes.stdout.trim()).toBe(APP_VERSION);

			const longRes = runCliSubprocess(["--version"]);
			expect(longRes.exitCode).toBe(0);
			expect(longRes.stdout.trim()).toBe(APP_VERSION);
		});

		test("-h and --help print usage including -v, --version and exit 0", () => {
			const res = runCliSubprocess(["--help"]);
			expect(res.exitCode).toBe(0);
			expect(res.stdout).toContain("Usage: nocrd9");
			expect(res.stdout).toContain("-v, --version");
			expect(res.stdout).toContain("-c, --check-permissions");
		});

		test("-c honors --disable-permission-checks, -n, -m, and envKeys priority before diagnostics", () => {
			const kcPath = createTempKubeconfig();
			const res = runCliSubprocess(
				[
					"-c",
					"--disable-permission-checks",
					"-n=custom-cli-ns",
					"--mode=namespaced",
				],
				{
					KUBECONFIG: kcPath,
					DISABLE_PERMISSION_CHECKS: undefined,
					MODE: undefined,
					NAMESPACE: undefined,
					DEFAULT_NAMESPACE: "legacy-ns",
				},
			);

			expect(res.exitCode).toBe(0);
			expect(res.stdout).toContain("Access Mode: namespaced");
			expect(res.stdout).toContain("Namespace  : custom-cli-ns");
			expect(res.stdout).toContain("[✔ ALLOWED]");
			expect(res.stdout).toContain("Diagnostics completed successfully.");

			// Verify envKeys priority in -c without -n flag
			const envRes = runCliSubprocess(["-c", "--disable-permission-checks"], {
				KUBECONFIG: kcPath,
				NAMESPACE: "primary-ns",
				DEFAULT_NAMESPACE: "legacy-ns",
			});
			expect(envRes.exitCode).toBe(0);
			expect(envRes.stdout).toContain("Namespace  : primary-ns");
		});

		test("exits 1 on invalid flags, ports, and incomplete TLS args", () => {
			const badPort = runCliSubprocess(["--port=70000"]);
			expect(badPort.exitCode).toBe(1);
			expect(badPort.stderr).toContain("Invalid port");

			const badTls = runCliSubprocess(["--tls-cert", "cert.pem"]);
			expect(badTls.exitCode).toBe(1);
			expect(badTls.stderr).toContain("--tls-cert and --tls-key");
		});

		test("handles spawn error cleanly and exits non-zero when runtime binary is unavailable", () => {
			const res = runCliSubprocess(["--runtime=deno"], {
				PATH: "",
			});
			expect(res.exitCode).toBe(1);
			expect(res.stderr).toContain("Failed to start deno");
		});
	});
});
