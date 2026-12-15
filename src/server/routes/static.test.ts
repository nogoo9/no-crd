import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetSessionKeyForTesting } from "~/k8s/index.js";
import { createTestApp, restoreEnv, saveEnv } from "~/server/test-helpers.js";
import { createFakeK8s } from "~/test-utils/index.js";

const ENV_KEYS = [
	"AUTH_ENABLED",
	"BASE_URL",
	"DOCS_DIR",
	"PROXY_SESSION_SECRET",
];

describe("Server Routes: Static Assets, Docs, Error HTML, Dotfiles, & Favicon", () => {
	let app: any = null;
	let docsDir = "";
	let savedEnv: Record<string, string | undefined> = {};

	beforeEach(() => {
		savedEnv = saveEnv(ENV_KEYS);
		for (const k of ENV_KEYS) {
			delete process.env[k];
		}
		process.env.AUTH_ENABLED = "false";
		process.env.PROXY_SESSION_SECRET = "test-static-session-secret-32byt";

		docsDir = mkdtempSync(join(tmpdir(), "nocrd-docs-test-"));
		writeFileSync(join(docsDir, "index.html"), "<h1>Docs Home</h1>");
		writeFileSync(join(docsDir, "guide.html"), "<h1>Guide Page</h1>");
		writeFileSync(join(docsDir, "style.css"), "body { color: #333; }");
		writeFileSync(join(docsDir, "app.js"), "console.log('docs');");
		writeFileSync(join(docsDir, ".secret"), "TOP_SECRET");
		process.env.DOCS_DIR = docsDir;
	});

	afterEach(async () => {
		if (app) {
			await app.close();
			app = null;
		}
		if (docsDir) {
			rmSync(docsDir, { recursive: true, force: true });
			docsDir = "";
		}
		_resetSessionKeyForTesting();
		restoreEnv(savedEnv);
	});

	test("serves /docs redirect with CORS, docs index/html/css/js MIME types, ?q=.. query strings, denies dotfiles & multi-encoded traversal, and serves /favicon.ico 204", async () => {
		process.env.BASE_URL = "/nocr";
		const fake = createFakeK8s();
		app = await createTestApp(fake.context, {
			sessionSecret: process.env.PROXY_SESSION_SECRET,
		});

		// 1. /docs redirect includes CORS headers
		const docsRedirect = await app.inject({ method: "GET", url: "/nocr/docs" });
		expect(docsRedirect.statusCode).toBe(302);
		expect(docsRedirect.headers.location).toBe("/nocr/docs/");
		expect(docsRedirect.headers["access-control-allow-origin"]).toBe("*");

		// 2. /docs/ serves index.html and MIME types
		const docsIndex = await app.inject({ method: "GET", url: "/nocr/docs/" });
		expect(docsIndex.statusCode).toBe(200);
		expect(docsIndex.headers["content-type"]).toContain("text/html");
		expect(docsIndex.body).toContain("Docs Home");

		const docsHtml = await app.inject({
			method: "GET",
			url: "/nocr/docs/guide",
		});
		expect(docsHtml.statusCode).toBe(200);
		expect(docsHtml.headers["content-type"]).toContain("text/html");
		expect(docsHtml.body).toContain("Guide Page");

		const docsCss = await app.inject({
			method: "GET",
			url: "/nocr/docs/style.css",
		});
		expect(docsCss.statusCode).toBe(200);
		expect(docsCss.headers["content-type"]).toContain("text/css");

		const docsJs = await app.inject({
			method: "GET",
			url: "/nocr/docs/app.js",
		});
		expect(docsJs.statusCode).toBe(200);
		expect(docsJs.headers["content-type"]).toContain("javascript");

		// 3. Query string with '..' on /docs/?q=.. is NOT blocked as path traversal
		const queryDots = await app.inject({
			method: "GET",
			url: "/nocr/docs/?q=..",
		});
		expect(queryDots.statusCode).toBe(200);

		// 4. Multi-pass encoded traversal on /docs/ returns 403
		for (const badPath of [
			"/nocr/docs/%25%32%65%25%32%65/secret",
			"/nocr/docs/%252e%252e/secret",
		]) {
			const travRes = await app.inject({ method: "GET", url: badPath });
			expect(travRes.statusCode).toBe(403);
		}

		// 5. Dotfiles denied on /docs/ (403 Forbidden from @fastify/static dotfiles: "deny")
		const dotfileRes = await app.inject({
			method: "GET",
			url: "/nocr/docs/.secret",
		});
		expect(dotfileRes.statusCode).toBe(403);

		// 6. /error.html and /ui/error.html both inject __NOCR_BASE_URL__
		for (const errPath of ["/nocr/error.html", "/nocr/ui/error.html"]) {
			const errRes = await app.inject({ method: "GET", url: errPath });
			expect(errRes.statusCode).toBe(200);
			expect(errRes.headers["content-type"]).toContain("text/html");
			expect(errRes.body).toContain('window.__NOCR_BASE_URL__ = "/nocr"');
		}

		// 7. /favicon.ico returns 204 with CORS headers
		const favRes = await app.inject({
			method: "GET",
			url: "/nocr/favicon.ico",
		});
		expect(favRes.statusCode).toBe(204);
		expect(favRes.headers["access-control-allow-origin"]).toBe("*");
	});

	test("BASE_URL=/docs does not falsely trigger /docs/ traversal guard on API routes", async () => {
		process.env.BASE_URL = "/docs";
		const fake = createFakeK8s();
		app = await createTestApp(fake.context, {
			sessionSecret: process.env.PROXY_SESSION_SECRET,
		});

		const favRes = await app.inject({
			method: "GET",
			url: "/docs/favicon.ico",
		});
		expect(favRes.statusCode).toBe(204);

		const healthRes = await app.inject({
			method: "GET",
			url: "/docs/healthz",
		});
		expect(healthRes.statusCode).toBe(200);
	});
});
