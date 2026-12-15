import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestApp } from "~/server/test-helpers.js";
import { createFakeK8s } from "~/test-utils/index.js";

describe("Server Routes: Themes (ADR-004)", () => {
	const originalEnv = { ...process.env };
	const tempDirs: string[] = [];
	let app: any = null;

	function makeTempThemesDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "nocrd-themes-test-"));
		tempDirs.push(dir);
		return dir;
	}

	beforeEach(() => {
		process.env.AUTH_ENABLED = "false";
		process.env.NAMESPACE = "nogoo9";
		delete process.env.THEMES_CONFIGMAP;
		delete process.env.THEMES_DIR;
		delete process.env.DISABLE_PERMISSION_CHECKS;
	});

	afterEach(async () => {
		if (app) {
			await app.close();
			app = null;
		}
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
		for (const key of Object.keys(process.env)) {
			if (!(key in originalEnv)) {
				delete process.env[key];
			}
		}
		Object.assign(process.env, originalEnv);
	});

	test("merges ConfigMap -> THEMES_DIR -> built-in themes in priority order without premature return", async () => {
		const customDir = makeTempThemesDir();
		writeFileSync(
			join(customDir, "dir-only.css"),
			"/* Name: Dir Only */\nbody { color: green; }",
		);
		writeFileSync(
			join(customDir, "shared-theme.css"),
			"/* Name: Dir Shared */\nbody { color: yellow; }",
		);

		const fake = createFakeK8s({
			configMaps: [
				{
					metadata: { name: "ui-themes", namespace: "nogoo9" },
					data: {
						"cm-only.css": "/* Name: ConfigMap Only */\nbody { color: red; }",
						"shared-theme.css":
							"/* Name: ConfigMap Shared */\nbody { color: purple; }",
						"default.css": "/* Name: Custom Default */\nbody { color: black; }",
					},
				},
			],
		});

		process.env.THEMES_CONFIGMAP = "ui-themes";
		process.env.THEMES_DIR = customDir;
		app = await createTestApp(fake.context, { sessionSecret: "s".repeat(32) });

		const listRes = await app.inject({ method: "GET", url: "/api/themes" });
		expect(listRes.statusCode).toBe(200);
		const themes = listRes.json() as Array<{ id: string; name: string }>;

		// Built-in themes are still included alongside ConfigMap and THEMES_DIR
		expect(
			themes.some((t) => t.id === "cm-only" && t.name === "ConfigMap Only"),
		).toBe(true);
		expect(
			themes.some((t) => t.id === "dir-only" && t.name === "Dir Only"),
		).toBe(true);
		expect(themes.some((t) => t.id === "nord")).toBe(true);

		// Priority deduplication: ConfigMap wins over THEMES_DIR
		const sharedEntries = themes.filter((t) => t.id === "shared-theme");
		expect(sharedEntries).toEqual([
			{ id: "shared-theme", name: "ConfigMap Shared" },
		]);

		// "default" is deduplicated (appears once)
		expect(themes.filter((t) => t.id === "default")).toHaveLength(1);

		// /api/v1/themes matches /api/themes
		const v1Res = await app.inject({ method: "GET", url: "/api/v1/themes" });
		expect(v1Res.statusCode).toBe(200);
		expect(v1Res.json()).toEqual(themes);

		// Detail endpoint respects ConfigMap > THEMES_DIR > built-in
		const sharedCss = await app.inject({
			method: "GET",
			url: "/api/themes/shared-theme",
		});
		expect(sharedCss.statusCode).toBe(200);
		expect(sharedCss.headers["content-type"]).toContain("text/css");
		expect(sharedCss.body).toContain("color: purple");

		const dirCss = await app.inject({
			method: "GET",
			url: "/api/themes/dir-only.css",
		});
		expect(dirCss.statusCode).toBe(200);
		expect(dirCss.body).toContain("color: green");

		const builtinCss = await app.inject({
			method: "GET",
			url: "/api/themes/nord",
		});
		expect(builtinCss.statusCode).toBe(200);
		expect(builtinCss.body.length).toBeGreaterThan(0);
	});

	test("allows ConfigMap and THEMES_DIR to override default.css and falls back to empty CSS when undefined", async () => {
		const customDir = makeTempThemesDir();
		writeFileSync(
			join(customDir, "default.css"),
			"/* Dir Default */\nbody { background: #111; }",
		);

		const fake = createFakeK8s({
			configMaps: [
				{
					metadata: { name: "ui-themes", namespace: "nogoo9" },
					data: {
						"default.css": "/* CM Default */\nbody { background: #222; }",
					},
				},
			],
		});

		process.env.THEMES_CONFIGMAP = "ui-themes";
		process.env.THEMES_DIR = customDir;
		app = await createTestApp(fake.context, { sessionSecret: "s".repeat(32) });

		// ConfigMap default.css wins
		const cmDefault = await app.inject({
			method: "GET",
			url: "/api/themes/default",
		});
		expect(cmDefault.statusCode).toBe(200);
		expect(cmDefault.body).toContain("CM Default");

		// Remove ConfigMap -> THEMES_DIR default.css wins
		delete process.env.THEMES_CONFIGMAP;
		const dirDefault = await app.inject({
			method: "GET",
			url: "/api/themes/default.css",
		});
		expect(dirDefault.statusCode).toBe(200);
		expect(dirDefault.body).toContain("Dir Default");

		// Point THEMES_DIR to empty dir -> falls back to ""
		process.env.THEMES_DIR = makeTempThemesDir();
		const emptyDefault = await app.inject({
			method: "GET",
			url: "/api/v1/themes/default",
		});
		expect(emptyDefault.statusCode).toBe(200);
		expect(emptyDefault.headers["content-type"]).toContain("text/css");
		expect(emptyDefault.body).toBe("");
	});

	test("validates theme IDs, prevents EISDIR on directory entries, and falls back cleanly on ConfigMap errors", async () => {
		const customDir = makeTempThemesDir();
		// Directory named like a theme CSS file (must not cause 500 EISDIR)
		mkdirSync(join(customDir, "dir-trap.css"), { recursive: true });
		// Invalid filename (must be skipped in list)
		writeFileSync(join(customDir, "bad.name.css"), "body {}");
		writeFileSync(join(customDir, "good-dir.css"), "body { color: teal; }");

		const fake = createFakeK8s({
			configMaps: [
				{
					metadata: { name: "ui-themes", namespace: "nogoo9" },
					data: {
						"../evil.css": "body {}",
						"bad.key.css": "body {}",
						"not-css.txt": "hello",
						"valid-cm.css": "body { color: navy; }",
					},
				},
			],
		});

		process.env.THEMES_CONFIGMAP = "ui-themes";
		process.env.THEMES_DIR = customDir;
		app = await createTestApp(fake.context, { sessionSecret: "s".repeat(32) });

		const listRes = await app.inject({ method: "GET", url: "/api/themes" });
		expect(listRes.statusCode).toBe(200);
		const ids = (listRes.json() as Array<{ id: string }>).map((t) => t.id);
		expect(ids).toContain("valid-cm");
		expect(ids).toContain("good-dir");
		expect(ids).not.toContain("dir-trap");
		expect(ids).not.toContain("bad.name");
		expect(ids).not.toContain("../evil");
		expect(ids).not.toContain("bad.key");

		// Directory trap returns 404, not 500 EISDIR
		const dirTrapRes = await app.inject({
			method: "GET",
			url: "/api/themes/dir-trap",
		});
		expect(dirTrapRes.statusCode).toBe(404);

		// Invalid IDs return 400
		const badIdRes = await app.inject({
			method: "GET",
			url: "/api/themes/bad.name",
		});
		expect(badIdRes.statusCode).toBe(400);

		const missingRes = await app.inject({
			method: "GET",
			url: "/api/themes/nonexistent-theme",
		});
		expect(missingRes.statusCode).toBe(404);

		// ConfigMap error logs warning and falls back gracefully to THEMES_DIR + built-in
		fake.injectFault("readNamespacedConfigMap", {
			statusCode: 500,
			message: "Internal K8s error",
		});
		const fallbackList = await app.inject({
			method: "GET",
			url: "/api/themes",
		});
		expect(fallbackList.statusCode).toBe(200);
		const fallbackIds = (fallbackList.json() as Array<{ id: string }>).map(
			(t) => t.id,
		);
		expect(fallbackIds).toContain("good-dir");
		expect(fallbackIds).toContain("nord");

		const fallbackDetail = await app.inject({
			method: "GET",
			url: "/api/themes/good-dir",
		});
		expect(fallbackDetail.statusCode).toBe(200);
		expect(fallbackDetail.body).toContain("color: teal");
	});
});
