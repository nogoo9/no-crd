import fs from "node:fs";
import path from "node:path";

function getAllFiles(dir: string): string[] {
	const files: string[] = [];
	if (!fs.existsSync(dir)) return files;
	for (const file of fs.readdirSync(dir)) {
		const fullPath = path.join(dir, file);
		if (fs.statSync(fullPath).isDirectory()) {
			files.push(...getAllFiles(fullPath));
		} else if (file.endsWith(".ts") || file.endsWith(".tsx")) {
			files.push(fullPath);
		}
	}
	return files;
}

/**
 * Replaces comments with spaces while preserving newlines so line numbers remain exact.
 */
function stripCommentsPreservingLines(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
		.replace(/^\s*\/\/.*$/gm, "");
}

// Matches static ES imports/re-exports (including multi-line), side-effect imports, and dynamic import()
const importPathRegex =
	/\bfrom\s*['"](~\/[^'"]+|\.\.?\/[^'"]*)['"]|(?:^|[;\n])\s*import\s*['"](~\/[^'"]+|\.\.?\/[^'"]*)['"]|\bimport\s*\(\s*['"](~\/[^'"]+|\.\.?\/[^'"]*)['"]\s*\)/g;

const allowedExtensions = /\.(?:js|json|yaml|yml|css)$/;

const srcDir = path.resolve("./src");
const files = getAllFiles(srcDir);
let hasError = false;

for (const file of files) {
	const rawContent = fs.readFileSync(file, "utf8");
	const content = stripCommentsPreservingLines(rawContent);
	const relativeFile = path.relative(process.cwd(), file);

	for (const match of content.matchAll(importPathRegex)) {
		const importPath = match[1] || match[2] || match[3];
		if (!importPath) continue;

		const lineNum = content.slice(0, match.index ?? 0).split("\n").length;
		const snippet = match[0].trim().replace(/\s+/g, " ");

		// Check 1: Disallow parent relative imports (../)
		if (importPath.startsWith("../") || importPath.includes("/../")) {
			console.error(
				`Error: Relative parent import found in ${relativeFile}:${lineNum}`,
			);
			console.error(`  > ${snippet}`);
			console.error(
				`  > Please use path alias (e.g. '~/') instead of relative parent paths ('../').\n`,
			);
			hasError = true;
		}

		// Check 2: Require trailing extension (.js, .json, etc.)
		if (!allowedExtensions.test(importPath)) {
			console.error(
				`Error: Missing or invalid file extension in ${relativeFile}:${lineNum}`,
			);
			console.error(`  > ${snippet}`);
			console.error(
				`  > ESM imports must have a trailing file extension (e.g. '.js', '.json').\n`,
			);
			hasError = true;
		}
	}
}

if (hasError) {
	console.error(
		"Check failed: Please fix the import path violations listed above.",
	);
	process.exit(1);
} else {
	console.log(
		"Success: All local imports (.ts and .tsx) are using path aliases and trailing file extensions correctly.",
	);
	process.exit(0);
}
