import path from "node:path";
import { getLogger } from "@logtape/logtape";
import type { FastifyInstance } from "fastify";
import { config } from "~/config/index.js";
import {
	readThemeCssFile,
	scanThemeDir,
	setCorsHeaders,
	themeDisplayName,
	VALID_THEME_ID_REGEX,
} from "~/server/helpers.js";
import type { RouteDeps } from "./index.js";

const logger = getLogger(["nogoo9", "routes", "themes"]);

export function registerThemesRoutes(
	api: FastifyInstance,
	deps: RouteDeps,
): void {
	const themeListHandler = async (_request: any, reply: any) => {
		setCorsHeaders(reply);
		try {
			const themes: Array<{ id: string; name: string }> = [
				{ id: "default", name: "Claude" },
			];
			const seenIds = new Set<string>(["default"]);

			// Source 1: ConfigMap (highest priority)
			const themesConfigMap = config.ui.themesConfigMap;
			if (themesConfigMap) {
				try {
					const k8sCtx = deps.getK8sContext();
					const ns = config.k8s.namespace;
					const cm = await k8sCtx.coreApi.readNamespacedConfigMap({
						name: themesConfigMap,
						namespace: ns,
					});
					const data = cm.data || {};
					for (const [file, content] of Object.entries(data)) {
						if (!file.endsWith(".css")) continue;
						const id = file.slice(0, -4);
						if (!VALID_THEME_ID_REGEX.test(id)) continue;
						if (seenIds.has(id)) continue;
						seenIds.add(id);
						themes.push({
							id,
							name: themeDisplayName(
								id,
								typeof content === "string" ? content : undefined,
							),
						});
					}
				} catch (cmErr) {
					logger.warn(
						"Failed to read themes ConfigMap '{name}' in namespace '{ns}': {error}",
						{ name: themesConfigMap, ns: config.k8s.namespace, error: cmErr },
					);
				}
			}

			// Source 2: Custom themes directory
			const themesDir = config.ui.themesDir;
			const resolvedDir = path.normalize(
				path.isAbsolute(themesDir)
					? themesDir
					: path.join(process.cwd(), themesDir),
			);
			scanThemeDir(resolvedDir, seenIds, themes);

			// Source 3: Built-in themes (lowest priority)
			const builtinDir = config.ui.builtinThemesDir;
			if (builtinDir) {
				scanThemeDir(builtinDir, seenIds, themes);
			}

			return themes;
		} catch (err) {
			logger.error("Failed to list themes: {error}", { error: err });
			reply.status(500);
			return { error: "Internal Server Error" };
		}
	};

	const themeDetailHandler = async (request: any, reply: any) => {
		setCorsHeaders(reply);

		const { themeId } = request.params as { themeId: string };
		const id = themeId.endsWith(".css") ? themeId.slice(0, -4) : themeId;

		if (!VALID_THEME_ID_REGEX.test(id)) {
			reply.status(400);
			return reply.send("Invalid theme ID");
		}

		try {
			// Source 1: ConfigMap
			const themesConfigMap = config.ui.themesConfigMap;
			if (themesConfigMap) {
				try {
					const k8sCtx = deps.getK8sContext();
					const ns = config.k8s.namespace;
					const cm = await k8sCtx.coreApi.readNamespacedConfigMap({
						name: themesConfigMap,
						namespace: ns,
					});
					const dataMap = new Map(Object.entries(cm.data || {}));
					const content = dataMap.get(`${id}.css`);
					if (content !== undefined) {
						reply.type("text/css; charset=utf-8");
						return reply.send(content);
					}
				} catch (cmErr) {
					logger.warn(
						"Failed to read themes ConfigMap '{name}' in namespace '{ns}': {error}",
						{ name: themesConfigMap, ns: config.k8s.namespace, error: cmErr },
					);
				}
			}

			// Source 2: Custom themes directory
			const cssContent = readThemeCssFile(config.ui.themesDir, id);
			if (cssContent !== null) {
				reply.type("text/css; charset=utf-8");
				return reply.send(cssContent);
			}

			// Source 3: Built-in themes
			const builtinDir = config.ui.builtinThemesDir;
			if (builtinDir) {
				const builtinContent = readThemeCssFile(builtinDir, id);
				if (builtinContent !== null) {
					reply.type("text/css; charset=utf-8");
					return reply.send(builtinContent);
				}
			}

			if (id === "default") {
				reply.type("text/css; charset=utf-8");
				return reply.send("");
			}

			reply.status(404);
			return reply.send("Theme not found");
		} catch (err) {
			logger.error("Failed to load theme {id}: {error}", { id, error: err });
			reply.status(500);
			return reply.send("Internal Server Error");
		}
	};

	api.get("/api/themes", themeListHandler);
	api.get("/api/v1/themes", themeListHandler);
	api.get("/api/themes/:themeId", themeDetailHandler);
	api.get("/api/v1/themes/:themeId", themeDetailHandler);
}
