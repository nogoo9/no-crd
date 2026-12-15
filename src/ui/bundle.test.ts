import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

describe("Bundled Admin UI", () => {
	const uiDir = join(process.cwd(), "dist", "ui");
	const uiPath = join(uiDir, "index.html");
	const errorPath = join(uiDir, "error.html");

	if (!existsSync(uiPath) || !existsSync(errorPath)) {
		execFileSync(process.execPath, ["run", "scripts/build-ui.ts"], {
			stdio: "pipe",
		});
	}

	test("dist/ui/index.html and dist/ui/error.html exist with essential HTML structure", () => {
		expect(existsSync(uiPath)).toBe(true);
		const html = readFileSync(uiPath, "utf-8");
		expect(html).toContain("<!DOCTYPE html>");
		expect(html).toContain('<div id="root"></div>');
		expect(html).toContain('<script type="module">');

		expect(existsSync(errorPath)).toBe(true);
		const errHtml = readFileSync(errorPath, "utf-8");
		expect(errHtml).toContain("<!DOCTYPE html>");
		expect(errHtml).toContain("encodeURIComponent(savedCustomTheme)");
		expect(errHtml).toContain("/api/v1/themes/");
	});

	test("bundled JavaScript has valid syntax and no top-level export statements", () => {
		const html = readFileSync(uiPath, "utf-8");
		const scriptMatch = html.match(
			/<script type="module">([\s\S]*?)<\/script>/i,
		);
		expect(scriptMatch).not.toBeNull();
		const bundledJs = scriptMatch?.[1] || "";

		expect(bundledJs.length).toBeGreaterThan(1000);
		// Ensure no standalone top-level export statements breaking non-module/standard scope
		expect(bundledJs).not.toMatch(/\bexport\s*\{/);
	});

	test("bundled JavaScript compiles without SyntaxError or parse errors", () => {
		const html = readFileSync(uiPath, "utf-8");
		const scriptMatch = html.match(
			/<script type="module">([\s\S]*?)<\/script>/i,
		);
		const bundledJs = scriptMatch?.[1] || "";

		expect(bundledJs.length).toBeGreaterThan(1000);
		// Verify JavaScript compiles clean without SyntaxError
		expect(() => new Function(bundledJs)).not.toThrow();
	});
});
