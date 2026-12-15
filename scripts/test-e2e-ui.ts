// Ensure global browser primitives exist for Bun runtime microtasks
const hadGlobalFile = "File" in globalThis;
const prevGlobalFile = (globalThis as any).File;
if (typeof (globalThis as any).File === "undefined") {
	(globalThis as any).File = class File {};
}

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createFastifyApp } from "~/server/index.js";

async function runUiE2eTest() {
	console.log("==> Starting UI E2E Verification Test...");

	const uiDistPath = join(process.cwd(), "dist", "ui", "index.html");
	const errorDistPath = join(process.cwd(), "dist", "ui", "error.html");
	if (!existsSync(uiDistPath) || !existsSync(errorDistPath)) {
		console.log("==> Building missing dist/ui assets...");
		execFileSync(process.execPath, ["run", "scripts/build-ui.ts"], {
			stdio: "inherit",
		});
	}

	const app = await createFastifyApp();
	const address = await app.listen({ port: 0, host: "127.0.0.1" });
	console.log(`==> UI E2E test server listening at ${address}`);

	const scheduledTimers = new Set<ReturnType<typeof setTimeout>>();
	const scheduledIntervals = new Set<ReturnType<typeof setInterval>>();

	try {
		// 1. Verify GET /ui
		const uiResp = await fetch(`${address}/ui`);
		if (!uiResp.ok) {
			throw new Error(`GET /ui failed with status ${uiResp.status}`);
		}
		const uiContentType = uiResp.headers.get("content-type") || "";
		if (!uiContentType.includes("text/html")) {
			throw new Error(
				`GET /ui content-type expected text/html, got ${uiContentType}`,
			);
		}
		const uiHtml = await uiResp.text();
		if (
			!uiHtml.includes("nogoo9 Pod Manager") ||
			!uiHtml.includes('<div id="root">')
		) {
			throw new Error("GET /ui HTML response missing expected markup elements");
		}
		console.log("✓ GET /ui returned 200 OK with valid HTML markup");

		// 2. Verify GET /ui/
		const uiSlashResp = await fetch(`${address}/ui/`);
		if (!uiSlashResp.ok) {
			throw new Error(`GET /ui/ failed with status ${uiSlashResp.status}`);
		}
		console.log("✓ GET /ui/ returned 200 OK");

		// 3. Verify GET /error.html and GET /ui/error.html
		for (const errEndpoint of ["/error.html", "/ui/error.html"]) {
			const errorResp = await fetch(`${address}${errEndpoint}`);
			if (!errorResp.ok) {
				throw new Error(
					`GET ${errEndpoint} failed with status ${errorResp.status}`,
				);
			}
			const errHtml = await errorResp.text();
			if (
				!errHtml.includes("window.__NOCR_BASE_URL__") ||
				!errHtml.includes("encodeURIComponent(savedCustomTheme)") ||
				!errHtml.includes("/api/v1/themes/")
			) {
				throw new Error(
					`GET ${errEndpoint} missing expected BASE_URL or theme fallback logic`,
				);
			}
			console.log(`✓ GET ${errEndpoint} returned 200 OK`);
		}

		// 4. Verify GET /api/themes
		const themesResp = await fetch(`${address}/api/themes`);
		if (!themesResp.ok) {
			throw new Error(
				`GET /api/themes failed with status ${themesResp.status}`,
			);
		}
		const themesData = (await themesResp.json()) as any;
		if (!Array.isArray(themesData)) {
			throw new Error(
				"GET /api/themes response format invalid (expected array)",
			);
		}
		console.log(
			`✓ GET /api/themes returned ${themesData.length} available themes`,
		);

		// 5. Verify GET /api/themes/default
		const defaultThemeResp = await fetch(`${address}/api/themes/default`);
		if (!defaultThemeResp.ok) {
			throw new Error(
				`GET /api/themes/default failed with status ${defaultThemeResp.status}`,
			);
		}
		console.log("✓ GET /api/themes/default returned 200 OK");

		// 5b. Verify dynamic rolesJsonPath/scopeJsonPath injection, <title> HTML escaping, $-safety, BASE_URL on /error.html & /ui/error.html, and </script> payload escaping
		const prevTitle = process.env.UI_TITLE;
		const prevBaseUrl = process.env.BASE_URL;
		const prevRolesPath = process.env.AUTH_ROLES_JSONPATH;
		const prevScopePath = process.env.AUTH_SCOPE_JSONPATH;
		process.env.UI_TITLE = 'nogoo9 $& $1 <script>alert("xss")</script> Title';
		process.env.BASE_URL = "/nocr";
		process.env.AUTH_ROLES_JSONPATH = "$['https://example.com/roles']";
		process.env.AUTH_SCOPE_JSONPATH = "$.custom.scopes";

		const customApp = await createFastifyApp();
		const customAddress = await customApp.listen({
			port: 0,
			host: "127.0.0.1",
		});
		try {
			const customUiResp = await fetch(`${customAddress}/nocr/ui`);
			if (!customUiResp.ok) {
				throw new Error(`Custom GET /nocr/ui failed: ${customUiResp.status}`);
			}
			const customHtml = await customUiResp.text();
			if (
				!customHtml.includes(
					"<title>nogoo9 $&amp; $1 &lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; Title</title>",
				)
			) {
				throw new Error("Expected HTML-escaped & $-safe <title> in UI HTML");
			}
			if (!customHtml.includes('window.__NOCR_BASE_URL__ = "/nocr"')) {
				throw new Error("Expected BASE_URL=/nocr injected into UI HTML");
			}
			if (customHtml.includes('<script>alert("xss")</script>')) {
				throw new Error("Unescaped <script> tag leaked into inline UI HTML");
			}
			if (
				!customHtml.includes(
					'"rolesJsonPath":"$[\'https://example.com/roles\']"',
				) ||
				!customHtml.includes('"scopeJsonPath":"$.custom.scopes"')
			) {
				throw new Error(
					"Missing rolesJsonPath or scopeJsonPath in window.__NOCR_OAUTH_CONFIG__",
				);
			}
			for (const errPath of ["/nocr/error.html", "/nocr/ui/error.html"]) {
				const errRes = await fetch(`${customAddress}${errPath}`);
				if (!errRes.ok) {
					throw new Error(`Custom GET ${errPath} failed: ${errRes.status}`);
				}
				const errHtml = await errRes.text();
				if (!errHtml.includes('window.__NOCR_BASE_URL__ = "/nocr"')) {
					throw new Error(`Expected BASE_URL=/nocr injected into ${errPath}`);
				}
			}
			console.log(
				"✓ Injected BASE_URL, rolesJsonPath/scopeJsonPath config, $-safety, and HTML/script escaping verified",
			);
		} finally {
			await customApp.close();
			if (prevTitle === undefined) delete process.env.UI_TITLE;
			else process.env.UI_TITLE = prevTitle;
			if (prevBaseUrl === undefined) delete process.env.BASE_URL;
			else process.env.BASE_URL = prevBaseUrl;
			if (prevRolesPath === undefined) delete process.env.AUTH_ROLES_JSONPATH;
			else process.env.AUTH_ROLES_JSONPATH = prevRolesPath;
			if (prevScopePath === undefined) delete process.env.AUTH_SCOPE_JSONPATH;
			else process.env.AUTH_SCOPE_JSONPATH = prevScopePath;
		}

		// 6. Extract and evaluate bundled UI JavaScript
		const scriptMatch = uiHtml.match(
			/<script type="module">([\s\S]*?)<\/script>/i,
		);
		if (!scriptMatch?.[1]) {
			throw new Error(
				'Could not find <script type="module"> tag in bundled UI HTML',
			);
		}
		const bundledJs = scriptMatch[1];
		console.log(
			`==> Testing bundled JS payload execution (${bundledJs.length} bytes)...`,
		);

		// Verify no top-level export statements
		if (/\bexport\s*\{/.test(bundledJs)) {
			throw new Error(
				"SyntaxError in bundle: Top-level export statement found",
			);
		}

		let docMock: any;

		class MockElement {
			nodeType = 1;
			nodeName = "DIV";
			tagName = "DIV";
			children: MockElement[] = [];
			childNodes: MockElement[] = [];
			attributes: any[] = [];
			style: Record<string, any> = {
				setProperty() {},
				getPropertyValue() {
					return "";
				},
				removeProperty() {
					return "";
				},
			};
			dataset: Record<string, string> = {};
			classList = { add: () => {}, remove: () => {}, toggle: () => {} };
			get ownerDocument() {
				return docMock;
			}
			setAttribute() {}
			removeAttribute() {}
			appendChild(child: any) {
				this.children.push(child);
				this.childNodes.push(child);
				return child;
			}
			insertBefore(child: any) {
				this.children.push(child);
				this.childNodes.push(child);
				return child;
			}
			removeChild() {}
			remove() {}
			addEventListener() {}
			removeEventListener() {}
			dispatchEvent() {
				return true;
			}
			contains() {
				return false;
			}
		}

		class MockText extends MockElement {
			nodeType = 3;
			nodeName = "#text";
			nodeValue = "";
		}
		class MockComment extends MockElement {
			nodeType = 8;
			nodeName = "#comment";
		}
		class MockDocument extends MockElement {
			nodeType = 9;
		}

		const rootEl = new MockElement();
		const headEl = new MockElement();
		const bodyEl = new MockElement();

		docMock = new Proxy(new MockDocument(), {
			get(target: any, prop: string) {
				if (prop === "nodeType") return 9;
				if (prop === "getElementById") {
					return (id: string) => (id === "root" ? rootEl : new MockElement());
				}
				if (prop === "createElement") {
					return () => new MockElement();
				}
				if (prop === "createTextNode") {
					return () => new MockText();
				}
				if (prop === "createComment") {
					return () => new MockComment();
				}
				if (prop === "createEvent") {
					return () => ({ initEvent: () => {} });
				}
				if (prop === "documentElement") return new MockElement();
				if (prop === "head") return headEl;
				if (prop === "body") return bodyEl;
				if (prop in target) return target[prop];
				return () => {};
			},
		});

		const mockClass = class {};

		const winMock: any = new Proxy(
			{
				location: {
					pathname: "/ui",
					href: `${address}/ui`,
					origin: address,
					search: "",
				},
				localStorage: {
					getItem: () => null,
					setItem: () => {},
					removeItem: () => {},
				},
				sessionStorage: {
					getItem: () => null,
					setItem: () => {},
					removeItem: () => {},
				},
				addEventListener: () => {},
				removeEventListener: () => {},
				dispatchEvent: () => true,
				postMessage: () => {},
				matchMedia: () => ({
					matches: false,
					addEventListener: () => {},
					removeEventListener: () => {},
				}),
				setTimeout: (
					fn: (...a: any[]) => void,
					ms?: number,
					...args: any[]
				) => {
					const id = setTimeout(() => {
						scheduledTimers.delete(id);
						fn(...args);
					}, ms);
					scheduledTimers.add(id);
					return id;
				},
				clearTimeout: (id: ReturnType<typeof setTimeout>) => {
					scheduledTimers.delete(id);
					clearTimeout(id);
				},
				setInterval: (
					fn: (...a: any[]) => void,
					ms?: number,
					...args: any[]
				) => {
					const id = setInterval(() => fn(...args), ms);
					scheduledIntervals.add(id);
					return id;
				},
				clearInterval: (id: ReturnType<typeof setInterval>) => {
					scheduledIntervals.delete(id);
					clearInterval(id);
				},
				history: { replaceState: () => {} },
				document: docMock,
				navigator: { userAgent: "Mozilla/5.0" },
				fetch: async () => ({
					ok: true,
					status: 200,
					headers: new Headers(),
					json: async () => ({}),
					text: async () => "",
				}),
				console: {
					...console,
					debug: () => {},
					error: () => {},
					log: () => {},
				},
				MessageChannel: class {
					port1 = { onmessage: null };
					port2 = { postMessage: () => {} };
				},
				File: (globalThis as any).File,
				Error: globalThis.Error,
				TypeError: globalThis.TypeError,
				SyntaxError: globalThis.SyntaxError,
				ReferenceError: globalThis.ReferenceError,
				Object: globalThis.Object,
				Array: globalThis.Array,
				Function: globalThis.Function,
				__NOCR_BASE_URL__: "",
				__NOCR_OAUTH_CONFIG__: {},
				__NOCR_UI_CONFIG__: {},
			},
			{
				has() {
					return true;
				},
				get(target: any, prop: string) {
					if (
						prop === "window" ||
						prop === "globalThis" ||
						prop === "self" ||
						prop === "parent" ||
						prop === "top"
					)
						return winMock;
					if (prop in target) return target[prop];
					if (
						typeof prop === "string" &&
						(prop.startsWith("HTML") || prop.endsWith("Element"))
					) {
						return mockClass;
					}
					return (globalThis as any)[prop] ?? mockClass;
				},
			},
		);

		let evalError: Error | null = null;
		try {
			const fn = new Function(
				"window",
				"document",
				"navigator",
				"fetch",
				"location",
				"localStorage",
				"sessionStorage",
				"MessageChannel",
				"setTimeout",
				"clearTimeout",
				"setInterval",
				"clearInterval",
				"Error",
				"TypeError",
				"SyntaxError",
				"ReferenceError",
				"globalThis",
				"self",
				bundledJs,
			);
			fn(
				winMock,
				docMock,
				winMock.navigator,
				winMock.fetch,
				winMock.location,
				winMock.localStorage,
				winMock.sessionStorage,
				winMock.MessageChannel,
				winMock.setTimeout,
				winMock.clearTimeout,
				winMock.setInterval,
				winMock.clearInterval,
				globalThis.Error,
				globalThis.TypeError,
				globalThis.SyntaxError,
				globalThis.ReferenceError,
				winMock,
				winMock,
			);
		} catch (err: any) {
			evalError = err;
		}

		if (evalError) {
			throw new Error(
				`Bundled JS evaluation failed with runtime error: ${evalError.message}`,
			);
		}
		console.log(
			"✓ Bundled JS evaluated cleanly without ReferenceError or SyntaxError",
		);

		// Allow scheduled microtasks/effects to settle, then clear any UI intervals
		await new Promise((r) => setTimeout(r, 50));
		for (const id of scheduledTimers) clearTimeout(id);
		for (const id of scheduledIntervals) clearInterval(id);

		console.log("==> UI E2E Verification Complete: SUCCESS");
	} finally {
		for (const id of scheduledTimers) clearTimeout(id);
		for (const id of scheduledIntervals) clearInterval(id);
		await app.close();
		if (!hadGlobalFile) {
			delete (globalThis as any).File;
		} else {
			(globalThis as any).File = prevGlobalFile;
		}
	}
}

runUiE2eTest().catch((err) => {
	console.error("UI E2E Verification Failed:", err);
	process.exit(1);
});
