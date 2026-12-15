/**
 * E2E Authentication, Session Security, JSONPath Variants, & Peer Discovery Suite
 *
 * Exercises all security and auth configurations against a 3-replica k3d cluster:
 * 1. RFC 9728 unauthenticated challenge headers
 * 2. Per-user scoped Keycloak token acquisition (readuser, writeuser, admin)
 * 3. Reserved label rejection on raw create_pod + spawn_workspace migration
 * 4. Tenant isolation, admin escalation, and forged args.jwtPayload rejection
 * 5. BFF cookie lifecycle: nocr_sess, nocr_token Issue #33 TTL clamp, header/cookie scrubbing,
 *    POST /auth/set-refresh -> nocr_refresh rotation, OAUTH_SERVER_TOKEN_URL, POST/GET /logout
 * 6. Embedded UI OAuth config contract (subJsonPath, rolesJsonPath, scopeJsonPath)
 * 7. JWT user-field JSONPath matrix ($.custom_user_id uppercase DNS-1123 pod naming,
 *    $.sub, $.profile.user_id + $.custom_roles, bracketed paths, bad@user|id -> 403, HS256, AUTH_ENABLED=false)
 * 8. Zero-secrets-RBAC 3-replica INTERNAL_PORT peer session-key convergence & workspace isolation
 */

import { createHmac } from "node:crypto";
import {
	BASE_URL,
	DEPLOYMENT_NAME,
	decodeJwt,
	fetchToken,
	fetchTokenResponse,
	makeMcpCall,
	NS,
	parseSetCookies,
	runKubectl,
	runKubectlJson,
	type TokenGrantResponse,
	waitForHealthzReady,
	waitForPodRunning,
	withDeploymentEnv,
} from "./e2e-helpers.js";

interface TestContext {
	readToken: string;
	writeGrant: TokenGrantResponse;
	writeToken: string;
	adminToken: string;
}

const WRITE_WS_ID = "writeuser-e2e-ws";
const WRITE_INLINE_WS_ID = "writeuser-inline-e2e-ws";
const ADMIN_WS_ID = "admin-e2e-ws";
const E2E_TEMPLATE_NAME = "e2e-token-api-echo";

function buildEchoSpec() {
	return {
		containers: [
			{
				name: "main",
				image: "nogoo9-registry.localhost:5001/bun:latest",
				command: [
					"bun",
					"-e",
					"Bun.serve({ port: 3000, fetch(req) { const headers = {}; req.headers.forEach((v, k) => { headers[k] = v; }); return Response.json({ url: req.url, headers }); } }); console.log('Echo server ready on 3000');",
				],
			},
		],
	};
}

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) {
		throw new Error(message);
	}
}

function extractMaxAge(cookieHeader: string): number | null {
	const match = cookieHeader.match(/(?:^|;\s*)Max-Age=(\d+)/i);
	return match?.[1] ? Number(match[1]) : null;
}

function signHs256Jwt(
	payload: Record<string, unknown>,
	secret: string,
	header: Record<string, unknown> = { alg: "HS256", typ: "JWT" },
): string {
	const encHeader = Buffer.from(JSON.stringify(header)).toString("base64url");
	const encBody = Buffer.from(JSON.stringify(payload)).toString("base64url");
	if (header.alg === "none") {
		return `${encHeader}.${encBody}.`;
	}
	const sig = createHmac("sha256", secret)
		.update(`${encHeader}.${encBody}`)
		.digest("base64url");
	return `${encHeader}.${encBody}.${sig}`;
}

async function runUnauthorizedChallenge() {
	console.log("\n[1/8] Testing RFC 9728 unauthenticated challenge headers...");
	const challengeRes = await makeMcpCall(null, "tools/list", {});
	assert(
		challengeRes.status === 401,
		`Expected 401 Unauthorized, got ${challengeRes.status}`,
	);
	const wwwAuth = challengeRes.headers.get("WWW-Authenticate");
	const link = challengeRes.headers.get("Link");
	assert(
		wwwAuth?.includes("/.well-known/oauth-protected-resource") &&
			link?.includes('rel="oauth-protected-resource"'),
		`Missing RFC 9728 metadata challenge headers: wwwAuth=${wwwAuth}, link=${link}`,
	);
	console.log("    ✅ RFC 9728 challenge verified.");
}

async function fetchTokens(): Promise<TestContext> {
	console.log("\n[2/8] Fetching per-user scoped tokens from Keycloak...");
	const readToken = await fetchToken(
		"readuser",
		"password",
		"openid mcp:read offline_access",
	);
	const writeGrant = await fetchTokenResponse(
		"writeuser",
		"password",
		"openid mcp:read mcp:write offline_access",
	);
	const writeToken = writeGrant.access_token;
	const adminToken = await fetchToken(
		"admin",
		"password",
		"openid mcp:read mcp:write nogoo9:admin offline_access",
	);

	const readClaims = decodeJwt(readToken);
	const readScopes = String(readClaims?.scope || "").split(/\s+/);
	assert(
		!readScopes.includes("mcp:write") && !readScopes.includes("nogoo9:admin"),
		`readuser unexpectedly inherited write/admin scopes: ${readClaims?.scope}`,
	);
	assert(
		writeGrant.refresh_token,
		"Expected offline_access refresh_token for writeuser",
	);
	console.log(
		`    ✅ Scoped tokens acquired (readuser scopes="${readClaims?.scope}").`,
	);
	return { readToken, writeGrant, writeToken, adminToken };
}

async function runPermissionsAndReservedLabelChecks(ctx: TestContext) {
	console.log(
		"\n[3/8] Verifying /permissions, readuser write restriction, & reserved create_pod label rejection...",
	);
	const permRes = await fetch(`${BASE_URL}/permissions`, {
		headers: { Authorization: `Bearer ${ctx.readToken}` },
	});
	if (!permRes.ok) {
		throw new Error(
			`/permissions failed for readuser: ${permRes.status} ${await permRes.text()}`,
		);
	}
	const permReport = (await permRes.json()) as any;
	assert(
		Array.isArray(permReport.enabledTools),
		"Invalid /permissions payload",
	);

	const blockedWrite = await makeMcpCall(ctx.readToken, "tools/call", {
		name: "spawn_workspace",
		arguments: { id: "blocked-read-ws", spec: buildEchoSpec() },
	});
	const blockedOk =
		blockedWrite.status === 403 || Boolean(blockedWrite.data?.result?.isError);
	assert(
		blockedOk,
		`Expected Forbidden/error when readuser calls spawn_workspace: ${JSON.stringify(blockedWrite)}`,
	);

	const reservedLabelRes = await makeMcpCall(ctx.writeToken, "tools/call", {
		name: "create_pod",
		arguments: {
			name: "reserved-label-probe",
			labels: {
				app: "nogoo9-mcp",
				"nogoo9/type": "workspace",
			},
			containers: [
				{
					name: "main",
					image: "nogoo9-registry.localhost:5001/bun:latest",
				},
			],
		},
	});
	const reservedBlocked =
		reservedLabelRes.status === 400 ||
		reservedLabelRes.status === 403 ||
		(reservedLabelRes.data?.result?.isError &&
			/reserved/i.test(JSON.stringify(reservedLabelRes.data.result)));
	assert(
		reservedBlocked,
		`Expected reserved app/nogoo9/* label rejection on create_pod: ${JSON.stringify(reservedLabelRes)}`,
	);
	console.log(
		"    ✅ Permissions, read-only guard, and reserved-label rejection verified.",
	);
}

async function provisionAndIsolateWorkspaces(
	ctx: TestContext,
): Promise<string> {
	console.log(
		"\n[4/8] Provisioning workspaces via spawn_workspace & testing isolation + forged jwtPayload...",
	);

	// Non-admin writeuser inline spawn_workspace MUST reject nogoo9/workspace-auth-mode and nogoo9/iam-role-arn
	for (const blockedAnn of [
		{ "nogoo9/workspace-auth-mode": "no-auth" },
		{ "nogoo9/iam-role-arn": "arn:aws:iam::123456789012:role/evil" },
	]) {
		const blockedInline = await makeMcpCall(ctx.writeToken, "tools/call", {
			name: "spawn_workspace",
			arguments: {
				id: "blocked-inline-ws",
				annotations: blockedAnn,
				spec: buildEchoSpec(),
			},
		});
		assert(
			blockedInline.data?.result?.isError === true,
			`Expected non-admin inline spawn_workspace with ${JSON.stringify(blockedAnn)} to be rejected: ${JSON.stringify(blockedInline)}`,
		);
	}

	// Admin creates temporary ConfigMap template with token-api + workspace-port=3000
	const createTmpl = await makeMcpCall(ctx.adminToken, "tools/call", {
		name: "create_template",
		arguments: {
			name: E2E_TEMPLATE_NAME,
			annotations: {
				"nogoo9/workspace-port": "3000",
				"nogoo9/workspace-auth-mode": "inject-headers,token-api",
			},
			spec: buildEchoSpec(),
		},
	});
	assert(
		createTmpl.status === 200 && !createTmpl.data?.result?.isError,
		`Failed to create admin template ${E2E_TEMPLATE_NAME}: ${JSON.stringify(createTmpl)}`,
	);

	const writeSpawn = await makeMcpCall(ctx.writeToken, "tools/call", {
		name: "spawn_workspace",
		arguments: {
			id: WRITE_WS_ID,
			templateRef: E2E_TEMPLATE_NAME,
		},
	});
	assert(
		writeSpawn.status === 200 && !writeSpawn.data?.result?.isError,
		`Failed to spawn ${WRITE_WS_ID}: ${JSON.stringify(writeSpawn)}`,
	);
	const writePodName: string =
		writeSpawn.data.result.structuredContent?.podName ||
		`ws-writeuser-${WRITE_WS_ID}`;

	// Verify non-admin inline spawn_workspace with benign nogoo9/workspace-port & nogoo9/workspace-name succeeds
	const writeInlineSpawn = await makeMcpCall(ctx.writeToken, "tools/call", {
		name: "spawn_workspace",
		arguments: {
			id: WRITE_INLINE_WS_ID,
			annotations: {
				"nogoo9/workspace-port": "3000",
				"nogoo9/workspace-name": "Writeuser Inline",
			},
			spec: buildEchoSpec(),
		},
	});
	assert(
		writeInlineSpawn.status === 200 && !writeInlineSpawn.data?.result?.isError,
		`Failed non-admin inline spawn_workspace with nogoo9/workspace-port: ${JSON.stringify(writeInlineSpawn)}`,
	);
	const writeInlinePodName: string =
		writeInlineSpawn.data.result.structuredContent?.podName ||
		`ws-writeuser-${WRITE_INLINE_WS_ID}`;
	const writeInlinePod = runKubectlJson([
		"get",
		"pod",
		writeInlinePodName,
		"-n",
		NS,
	]);
	assert(
		writeInlinePod.metadata?.annotations?.["nogoo9/workspace-port"] === "3000",
		`Expected nogoo9/workspace-port=3000 on ${writeInlinePodName}, got ${writeInlinePod.metadata?.annotations?.["nogoo9/workspace-port"]}`,
	);
	await makeMcpCall(ctx.writeToken, "tools/call", {
		name: "stop_workspace",
		arguments: { id: WRITE_INLINE_WS_ID },
	});

	const adminSpawn = await makeMcpCall(ctx.adminToken, "tools/call", {
		name: "spawn_workspace",
		arguments: {
			id: ADMIN_WS_ID,
			annotations: {
				"nogoo9/workspace-port": "3000",
			},
			spec: buildEchoSpec(),
		},
	});
	assert(
		adminSpawn.status === 200 && !adminSpawn.data?.result?.isError,
		`Failed to spawn ${ADMIN_WS_ID}: ${JSON.stringify(adminSpawn)}`,
	);
	const adminPodName: string =
		adminSpawn.data.result.structuredContent?.podName ||
		`ws-admin-${ADMIN_WS_ID}`;

	// Forged args.jwtPayload escalation attempt by writeuser
	const forgedList = await makeMcpCall(ctx.writeToken, "tools/call", {
		name: "list_pods",
		arguments: {
			jwtPayload: {
				custom_user_id: "admin",
				custom_roles: ["nogoo9-admin"],
				scope: "openid mcp:read mcp:write nogoo9:admin",
			},
		},
	});
	const forgedText = JSON.stringify(forgedList.data?.result || {});
	assert(
		!forgedText.includes(adminPodName),
		`Security failure: forged args.jwtPayload exposed admin pod ${adminPodName}`,
	);

	// Admin escalation can inspect writeuser workspace
	const adminInspect = await makeMcpCall(ctx.adminToken, "tools/call", {
		name: "get_workspace",
		arguments: { id: WRITE_WS_ID },
	});
	assert(
		adminInspect.status === 200 && !adminInspect.data?.result?.isError,
		`Expected admin escalation on ${WRITE_WS_ID}`,
	);

	// readuser cannot fetch events or stop writeuser workspace
	const crossEvents = await makeMcpCall(ctx.readToken, "tools/call", {
		name: "get_workspace_events",
		arguments: { id: WRITE_WS_ID },
	});
	assert(
		crossEvents.data?.result?.isError === true,
		"readuser was allowed to view writeuser workspace events",
	);

	const ready = await waitForPodRunning(writePodName, 90);
	assert(ready, `Workspace pod ${writePodName} did not reach Running`);
	await waitForPodRunning(adminPodName, 60);
	console.log(
		`    ✅ Workspaces provisioned (${writePodName}, ${adminPodName}) and isolation/anti-spoofing verified.`,
	);
	return writePodName;
}

async function runProxySessionRefreshAndLogoutTests(ctx: TestContext) {
	console.log(
		"\n[5/8] Testing BFF cookies (Issue #33 TTL clamp), header/cookie scrubbing, refresh rotation, & POST logout...",
	);
	const proxyUrl = `${BASE_URL}/route/${WRITE_WS_ID}/`;

	const proxyRes = await fetch(`${proxyUrl}whoami?check=1`, {
		headers: {
			Authorization: `Bearer ${ctx.writeToken}`,
			Cookie: "app_pref=ok; nocr_refresh=forged-refresh; nocr_sess=forged-sess",
			"x-user-sub": "forged-admin",
			"x-user-roles": "nogoo9-admin",
			"x-workspace-jwt": "forged-jwt",
			"x-forwarded-user": "forged-forwarded",
			"x-forwarded-email": "evil@attacker.local",
		},
	});
	if (!proxyRes.ok) {
		throw new Error(
			`Proxy request failed: ${proxyRes.status} ${await proxyRes.text()}`,
		);
	}

	const setCookies = parseSetCookies(proxyRes.headers);
	const sessCookieLine = setCookies.find((c) => c.startsWith("nocr_sess="));
	const tokenCookieLine = setCookies.find((c) => c.startsWith("nocr_token="));
	assert(sessCookieLine, `Missing nocr_sess in Set-Cookie: ${setCookies}`);
	assert(
		sessCookieLine.includes("Path=/nocr/"),
		`Expected prefixed cookie Path=/nocr/ on nocr_sess, got: ${sessCookieLine}`,
	);
	assert(tokenCookieLine, `Missing nocr_token in Set-Cookie: ${setCookies}`);
	assert(
		tokenCookieLine.includes(`Path=/nocr/route/${WRITE_WS_ID}/`),
		`Expected prefixed cookie Path on nocr_token, got: ${tokenCookieLine}`,
	);
	const tokenMaxAge = extractMaxAge(tokenCookieLine);
	assert(
		tokenMaxAge !== null && tokenMaxAge > 0 && tokenMaxAge <= 35,
		`Issue #33 clamp check expected nocr_token Max-Age <= 35 (realm accessTokenLifespan=30), got ${tokenMaxAge}`,
	);

	const echoed = (await proxyRes.json()) as {
		url: string;
		headers: Record<string, string>;
	};
	assert(
		echoed.headers["x-user-sub"] === "writeuser",
		`Expected x-user-sub=writeuser, got ${echoed.headers["x-user-sub"]}`,
	);
	const actualRoles = new Set(
		(echoed.headers["x-user-roles"] || "")
			.split(",")
			.map((r) => r.trim())
			.filter(Boolean),
	);
	const expectedRoles = ["mcp-writer", "offline_access", "mcp-reader"];
	const rolesMatch =
		actualRoles.size === expectedRoles.length &&
		expectedRoles.every((r) => actualRoles.has(r));
	assert(
		!echoed.headers["x-forwarded-email"] &&
			echoed.headers["x-workspace-jwt"] === ctx.writeToken &&
			echoed.headers["x-workspace-jwt"] !== "forged-jwt" &&
			rolesMatch &&
			echoed.headers["x-forwarded-user"] === "writeuser",
		`Forged headers were not properly scrubbed/re-injected: ${JSON.stringify(echoed.headers)}`,
	);
	assert(
		echoed.headers.cookie === "app_pref=ok",
		`Expected nocr_* cookies scrubbed leaving only app_pref=ok, got: ${echoed.headers.cookie}`,
	);

	const sessPair = sessCookieLine.split(";")[0]!;
	const tokenPair = tokenCookieLine.split(";")[0]!;

	// nocr_sess alone on /mcp and on workspace proxy (verifies session-only request omits authorization and x-workspace-jwt)
	const sessMcp = await makeMcpCall(
		null,
		"tools/list",
		{},
		{ cookie: sessPair },
	);
	assert(
		sessMcp.status === 200,
		`Expected /mcp with nocr_sess alone to return 200, got ${sessMcp.status}`,
	);
	const sessProxyRes = await fetch(`${proxyUrl}sess-check`, {
		headers: {
			Cookie: `${sessPair}; app_pref=ok`,
			Authorization: "Basic ZmFrZTpjcmVkcw==",
			"x-workspace-jwt": "forged-jwt",
		},
	});
	assert(
		sessProxyRes.ok,
		`Expected proxy with nocr_sess alone to return 200, got ${sessProxyRes.status}`,
	);
	const sessEchoed = (await sessProxyRes.json()) as {
		headers: Record<string, string>;
	};
	assert(
		!sessEchoed.headers.authorization &&
			!sessEchoed.headers["x-workspace-jwt"] &&
			sessEchoed.headers["x-user-sub"] === "writeuser",
		`Session-only proxy leaked authorization or x-workspace-jwt: ${JSON.stringify(sessEchoed.headers)}`,
	);

	// nocr_token alone on workspace sub-resource
	const tokProxy = await fetch(`${proxyUrl}sub`, {
		headers: { Cookie: tokenPair },
	});
	assert(
		tokProxy.status === 200,
		`Expected proxy with nocr_token alone to return 200, got ${tokProxy.status}`,
	);

	// Seed refresh token via POST /auth/set-refresh and verify OAUTH_SERVER_TOKEN_URL backchannel refresh
	const setRefreshRes = await fetch(`${BASE_URL}/auth/set-refresh`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${ctx.writeToken}`,
			Cookie: sessPair,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			refresh_token: ctx.writeGrant.refresh_token,
			refresh_expires_in: ctx.writeGrant.refresh_expires_in,
		}),
	});
	if (!setRefreshRes.ok) {
		throw new Error(
			`POST /auth/set-refresh failed: ${setRefreshRes.status} ${await setRefreshRes.text()}`,
		);
	}
	const setRefreshCookies = parseSetCookies(setRefreshRes.headers);
	const refreshCookieLine = setRefreshCookies.find((c) =>
		c.startsWith("nocr_refresh="),
	);
	assert(
		refreshCookieLine,
		"Expected nocr_refresh cookie from /auth/set-refresh",
	);
	assert(
		refreshCookieLine.includes("Path=/nocr/"),
		`Expected prefixed cookie Path=/nocr/ on nocr_refresh, got: ${refreshCookieLine}`,
	);
	const refreshPair = refreshCookieLine.split(";")[0]!;

	const refreshApiRes = await fetch(`${proxyUrl}_auth/refresh`, {
		method: "POST",
		headers: { Cookie: `${sessPair}; ${refreshPair}` },
	});
	if (!refreshApiRes.ok) {
		throw new Error(
			`POST /_auth/refresh (OAUTH_SERVER_TOKEN_URL) failed: ${refreshApiRes.status} ${await refreshApiRes.text()}`,
		);
	}
	const refreshApiCookies = parseSetCookies(refreshApiRes.headers);
	assert(
		refreshApiCookies.some((c) => c.startsWith("nocr_sess=")) &&
			refreshApiCookies.some((c) => c.startsWith("nocr_refresh=")),
		"Expected both nocr_sess and rotated nocr_refresh in /_auth/refresh Set-Cookie",
	);

	// CSRF-safe logout: GET -> 405, POST -> 200 clearing cookies
	const getLogout = await fetch(`${BASE_URL}/logout`, { method: "GET" });
	assert(
		getLogout.status === 405 &&
			(getLogout.headers.get("allow") || "").toUpperCase().includes("POST"),
		`Expected GET /logout -> 405 with Allow: POST, got ${getLogout.status}`,
	);
	const postLogout = await fetch(`${BASE_URL}/logout`, {
		method: "POST",
		headers: { Cookie: sessPair },
	});
	assert(postLogout.ok, `POST /logout failed: ${postLogout.status}`);
	const clearedCookies = parseSetCookies(postLogout.headers);
	assert(
		clearedCookies.some(
			(c) =>
				c.startsWith("nocr_sess=;") &&
				c.includes("Max-Age=0") &&
				c.includes("Path=/nocr/"),
		),
		`Expected POST /logout to clear nocr_sess at Path=/nocr/: ${clearedCookies}`,
	);
	console.log(
		"    ✅ Cookie TTL clamping, header/cookie scrubbing, /_auth/refresh, & POST-only /logout verified.",
	);
}

async function runUiContractCheck() {
	console.log("\n[6/8] Verifying embedded UI OAuth config contract...");
	const uiRes = await fetch(`${BASE_URL}/ui`);
	assert(uiRes.ok, `GET ${BASE_URL}/ui failed: ${uiRes.status}`);
	const html = await uiRes.text();
	assert(
		html.includes("subJsonPath") &&
			html.includes("rolesJsonPath") &&
			html.includes("scopeJsonPath"),
		"Missing JSONPath fields in window.__NOCR_OAUTH_CONFIG__",
	);
	console.log("    ✅ UI OAuth JSONPath config contract verified.");
}

async function runJwtUserFieldAndAuthModeMatrix() {
	console.log(
		"\n[7/8] Testing all JWT user-field JSONPath configs & auth modes via deployment rollout...",
	);

	// A. Uppercase/underscore user claim under default $.custom_user_id (Test_User_Alpha -> DNS-1123 pod)
	const upperToken = await fetchToken("upperuser", "password");
	const upperSpawn = await makeMcpCall(upperToken, "tools/call", {
		name: "spawn_workspace",
		arguments: {
			id: "upper-e2e-ws",
			spec: buildEchoSpec(),
		},
	});
	assert(
		upperSpawn.status === 200 && !upperSpawn.data?.result?.isError,
		`Failed to spawn workspace for upperuser (Test_User_Alpha): ${JSON.stringify(upperSpawn)}`,
	);
	const upperPodName: string =
		upperSpawn.data.result.structuredContent?.podName || "";
	assert(
		/^ws-test-user-alpha-[a-z0-9-]+$/.test(upperPodName),
		`Expected normalized DNS-1123 pod name ws-test-user-alpha-..., got ${upperPodName}`,
	);
	const upperPodObj = runKubectlJson(["get", "pod", upperPodName, "-n", NS]);
	assert(
		upperPodObj.metadata?.labels?.["nogoo9/user-sub"] === "Test_User_Alpha",
		`Expected preserved nogoo9/user-sub label Test_User_Alpha, got ${upperPodObj.metadata?.labels?.["nogoo9/user-sub"]}`,
	);
	await makeMcpCall(upperToken, "tools/call", {
		name: "stop_workspace",
		arguments: { id: "upper-e2e-ws" },
	});

	// B. Invalid K8s-label sub (bad@user|id) -> 403 InvalidUserIdentityError
	const badSubToken = await fetchToken("badsubuser", "password");
	for (const probePath of [
		`${BASE_URL}/permissions`,
		`${BASE_URL}/route/${WRITE_WS_ID}/`,
	]) {
		const res = await fetch(probePath, {
			headers: { Authorization: `Bearer ${badSubToken}` },
		});
		assert(
			res.status === 403,
			`Expected 403 InvalidUserIdentityError on ${probePath} for bad@user|id, got ${res.status}`,
		);
	}
	const badMcp = await makeMcpCall(badSubToken, "tools/list", {});
	assert(
		badMcp.status === 403,
		`Expected 403 InvalidUserIdentityError on /mcp, got ${badMcp.status}`,
	);

	// C. AUTH_SUB_JSONPATH=$.sub
	await withDeploymentEnv({ AUTH_SUB_JSONPATH: "$.sub" }, async () => {
		const subTok = await fetchToken("readuser", "password");
		const res = await fetch(`${BASE_URL}/permissions`, {
			headers: { Authorization: `Bearer ${subTok}` },
		});
		assert(
			res.status === 200,
			`Expected 200 under AUTH_SUB_JSONPATH=$.sub, got ${res.status}`,
		);
	});

	// D. Nested dot JSONPath ($.profile.user_id + $.custom_roles)
	await withDeploymentEnv(
		{
			AUTH_SUB_JSONPATH: "$.profile.user_id",
			AUTH_ROLES_JSONPATH: "$.custom_roles",
		},
		async () => {
			const nestedTok = await fetchToken("nesteduser", "password");
			const spawnRes = await makeMcpCall(nestedTok, "tools/call", {
				name: "spawn_workspace",
				arguments: { id: "nested-e2e-ws", spec: buildEchoSpec() },
			});
			assert(
				spawnRes.status === 200 && !spawnRes.data?.result?.isError,
				`Failed spawn under $.profile.user_id: ${JSON.stringify(spawnRes)}`,
			);
			const podName: string = spawnRes.data.result.structuredContent?.podName;
			const podObj = runKubectlJson(["get", "pod", podName, "-n", NS]);
			assert(
				podObj.metadata?.labels?.["nogoo9/user-sub"] === "nested-user-99",
				`Expected nogoo9/user-sub=nested-user-99, got ${podObj.metadata?.labels?.["nogoo9/user-sub"]}`,
			);
			await makeMcpCall(nestedTok, "tools/call", {
				name: "stop_workspace",
				arguments: { id: "nested-e2e-ws" },
			});
		},
	);

	// E. Bracketed JSONPath ($['profile']['user_id'] + $['https://nogoo9/roles'])
	await withDeploymentEnv(
		{
			AUTH_SUB_JSONPATH: "$['profile']['user_id']",
			AUTH_ROLES_JSONPATH: "$['https://nogoo9/roles']",
		},
		async () => {
			const nestedTok = await fetchToken("nesteduser", "password");
			const res = await fetch(`${BASE_URL}/permissions`, {
				headers: { Authorization: `Bearer ${nestedTok}` },
			});
			assert(
				res.status === 200,
				`Expected 200 under bracketed JSONPaths, got ${res.status}`,
			);
		},
	);

	// F. HS256 JWT mode + custom AUTH_SCOPE_JSONPATH verification
	const hsSecret = "k3d-e2e-hs256-test-secret-minimum-32bytes!";
	await withDeploymentEnv(
		{
			JWKS_URI: null,
			JWT_PUBLIC_KEY: null,
			AUTH_ISSUER: null,
			JWT_SECRET: hsSecret,
			AUTH_SUB_JSONPATH: "$.sub",
			AUTH_ROLES_JSONPATH: "$.roles",
			AUTH_SCOPE_JSONPATH: "$.custom.scopes",
		},
		async () => {
			const validHs = signHs256Jwt(
				{
					sub: "hs-e2e-user",
					aud: "http://localhost:8080",
					roles: ["mcp-reader"],
					custom: { scopes: "mcp:read" },
					exp: Math.floor(Date.now() / 1000) + 300,
				},
				hsSecret,
			);
			const okRes = await fetch(`${BASE_URL}/permissions`, {
				headers: { Authorization: `Bearer ${validHs}` },
			});
			assert(
				okRes.status === 200,
				`Expected HS256 + custom AUTH_SCOPE_JSONPATH 200, got ${okRes.status}`,
			);

			const wrongScopeClaimHs = signHs256Jwt(
				{
					sub: "hs-e2e-user",
					aud: "http://localhost:8080",
					roles: ["mcp-reader"],
					scope: "mcp:read",
					exp: Math.floor(Date.now() / 1000) + 300,
				},
				hsSecret,
			);
			const missingScopeRes = await fetch(`${BASE_URL}/permissions`, {
				headers: { Authorization: `Bearer ${wrongScopeClaimHs}` },
			});
			assert(
				missingScopeRes.status === 403,
				`Expected 403 when token lacks custom $.custom.scopes claim, got ${missingScopeRes.status}`,
			);

			const noneJwt = signHs256Jwt(
				{
					sub: "hs-e2e-user",
					aud: "http://localhost:8080",
					exp: Math.floor(Date.now() / 1000) + 300,
				},
				hsSecret,
				{ alg: "none", typ: "JWT" },
			);
			const badRes = await fetch(`${BASE_URL}/permissions`, {
				headers: { Authorization: `Bearer ${noneJwt}` },
			});
			assert(
				badRes.status === 401,
				`Expected alg:none rejection (401), got ${badRes.status}`,
			);
		},
	);

	// G. AUTH_ENABLED=false mode
	await withDeploymentEnv({ AUTH_ENABLED: "false" }, async () => {
		const res = await fetch(`${BASE_URL}/permissions`);
		assert(
			res.status === 200,
			`Expected 200 unauthenticated under AUTH_ENABLED=false, got ${res.status}`,
		);
	});

	console.log(
		"    ✅ All JWT user-field JSONPath variants & auth modes verified.",
	);
}

async function runZeroSecretsPeerDiscoveryTest(workspacePodName: string) {
	console.log(
		"\n[8/8] Verifying no-secrets-RBAC 3-replica INTERNAL_PORT peer discovery & workspace isolation...",
	);

	const clusterRole = runKubectlJson(["get", "clusterrole", "nogoo-mcp"]);
	const hasSecretsRule = (clusterRole.rules || []).some(
		(rule: any) =>
			Array.isArray(rule.resources) && rule.resources.includes("secrets"),
	);
	assert(
		!hasSecretsRule,
		"ClusterRole nogoo-mcp must NOT grant secrets RBAC for zero-secrets peer discovery test",
	);

	runKubectl([
		"delete",
		"secret",
		"nogoo9-session-key",
		"-n",
		NS,
		"--ignore-not-found",
	]);
	runKubectl(["rollout", "restart", `deployment/${DEPLOYMENT_NAME}`, "-n", NS]);
	runKubectl([
		"rollout",
		"status",
		`deployment/${DEPLOYMENT_NAME}`,
		"-n",
		NS,
		"--timeout=120s",
	]);
	await waitForHealthzReady();

	// Mint nocr_sess using a fresh token (realm accessTokenLifespan=30s) and confirm all replicas accept it
	const freshWriteToken = await fetchToken("writeuser", "password");
	const seedRes = await fetch(`${BASE_URL}/route/${WRITE_WS_ID}/`, {
		headers: { Authorization: `Bearer ${freshWriteToken}` },
	});
	const sessCookie = parseSetCookies(seedRes.headers).find((c) =>
		c.startsWith("nocr_sess="),
	);
	assert(sessCookie, "Failed to mint nocr_sess after 3-replica peer restart");
	const sessPair = sessCookie.split(";")[0]!;

	for (let i = 0; i < 12; i++) {
		const mcpRes = await makeMcpCall(
			null,
			"tools/list",
			{},
			{ cookie: sessPair },
		);
		assert(
			mcpRes.status === 200,
			`Cross-replica nocr_sess call #${i + 1} failed with status ${mcpRes.status}`,
		);
	}

	// Verify /internal/session-key is 404 through Ingress
	const ingressInternalRes = await fetch(`${BASE_URL}/internal/session-key`);
	assert(
		ingressInternalRes.status === 404,
		`Expected 404 for ${BASE_URL}/internal/session-key via Ingress, got ${ingressInternalRes.status}`,
	);

	// Verify spawned workspace pod querying controller pod port 3001 gets 403
	const controllerPods = runKubectlJson([
		"get",
		"pods",
		"-n",
		NS,
		"-l",
		"app=nogoo9-mcp",
	]);
	const firstCtrlIp: string | undefined =
		controllerPods.items?.[0]?.status?.podIP;
	assert(firstCtrlIp, "Could not resolve controller pod IP");

	const execOut = runKubectl([
		"exec",
		workspacePodName,
		"-n",
		NS,
		"--",
		"bun",
		"-e",
		`fetch("http://${firstCtrlIp}:3001/internal/session-key", { headers: { "X-Nogoo9-Internal": "${NS}" } }).then(r => console.log("STATUS:" + r.status))`,
	]);
	assert(
		execOut.includes("STATUS:403"),
		`Expected 403 when workspace pod probes controller INTERNAL_PORT:3001, got: ${execOut}`,
	);
	console.log(
		"    ✅ 3-replica zero-secrets-RBAC INTERNAL_PORT peer sharing and isolation verified.",
	);
}

async function cleanupPods(ctx: TestContext) {
	console.log("\nCleaning up E2E auth test workspaces...");
	for (const id of [
		WRITE_WS_ID,
		WRITE_INLINE_WS_ID,
		ADMIN_WS_ID,
		"upper-e2e-ws",
		"nested-e2e-ws",
	]) {
		try {
			await makeMcpCall(ctx.adminToken, "tools/call", {
				name: "stop_workspace",
				arguments: { id },
			});
		} catch {}
		try {
			runKubectl([
				"delete",
				"pod",
				"-l",
				`nogoo9/workspace-id=${id}`,
				"-n",
				NS,
				"--ignore-not-found",
				"--wait=true",
				"--grace-period=0",
				"--force",
			]);
		} catch {}
	}
	try {
		await makeMcpCall(ctx.adminToken, "tools/call", {
			name: "delete_template",
			arguments: { name: E2E_TEMPLATE_NAME },
		});
	} catch {}
	try {
		runKubectl([
			"delete",
			"configmap",
			E2E_TEMPLATE_NAME,
			"-n",
			NS,
			"--ignore-not-found",
		]);
	} catch {}
}

async function main() {
	console.log("==> Beginning Consolidated k3d E2E Auth & Security Suite...");

	await runUnauthorizedChallenge();
	const ctx = await fetchTokens();
	await runPermissionsAndReservedLabelChecks(ctx);
	await cleanupPods(ctx);

	try {
		const writePodName = await provisionAndIsolateWorkspaces(ctx);
		await runProxySessionRefreshAndLogoutTests(ctx);
		await runUiContractCheck();
		await runJwtUserFieldAndAuthModeMatrix();
		await runZeroSecretsPeerDiscoveryTest(writePodName);
	} finally {
		await cleanupPods(ctx);
	}

	console.log(
		"\n🎉 ALL CONSOLIDATED K3D AUTH, JSONPATH, & PEER-DISCOVERY E2E TESTS PASSED!",
	);
}

main().catch((err) => {
	console.error("\n❌ E2E AUTH TEST FAILED:", err);
	process.exit(1);
});
