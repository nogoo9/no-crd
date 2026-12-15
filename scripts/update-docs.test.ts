import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildPermissionsMarkdown,
	replaceInFile,
	resolveDocsRelativeLinks,
	syncAdrs,
} from "./update-docs.js";

describe("scripts/update-docs.ts", () => {
	let tempDir = "";

	afterEach(() => {
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
			tempDir = "";
		}
	});

	test("normalizes Windows backslash and drive-letter paths to POSIX relative links under docs/", () => {
		const content = "See [ADR-008](docs/decisions/ADR-008.md).";
		expect(
			resolveDocsRelativeLinks(
				"C:\\Users\\dev\\repo\\docs\\deploy\\configuration.md",
				content,
				"c:\\Users\\dev\\repo",
			),
		).toBe("See [ADR-008](../decisions/ADR-008.md).");

		expect(
			resolveDocsRelativeLinks(
				"docs\\deploy\\configuration.md",
				content,
				"C:\\Users\\dev\\repo",
			),
		).toBe("See [ADR-008](../decisions/ADR-008.md).");

		expect(
			resolveDocsRelativeLinks(
				"C:\\Users\\dev\\repo\\README.md",
				content,
				"C:\\Users\\dev\\repo",
			),
		).toBe("See [ADR-008](docs/decisions/ADR-008.md).");
	});

	test("renders events:list description and pods/log subresource cleanly", () => {
		const md = buildPermissionsMarkdown();
		expect(md).toContain("### Resource: `events`");
		expect(md).toContain(
			"| `list` | `get_workspace_events` | List pod lifecycle events. |",
		);
		expect(md).toContain("### Resource: `pods/log`");
		expect(md).toContain(
			"| `get` | `get_pod_logs` | Retrieve standard output/error logs from pod containers. |",
		);
	});

	test("replaceInFile uses function replacer so $&/$1 are never corrupted", () => {
		tempDir = mkdtempSync(join(tmpdir(), "nocrd-docs-replace-"));
		const docFile = join(tempDir, "README.md");
		writeFileSync(
			docFile,
			"Header\n<!-- START -->\nold\n<!-- END -->\nFooter\n",
		);

		replaceInFile(docFile, "<!-- START -->", "<!-- END -->", "Cost $& $1 $$");
		const updated = readFileSync(docFile, "utf-8");
		expect(updated).toBe(
			"Header\n<!-- START -->\n\nCost $& $1 $$\n\n<!-- END -->\nFooter\n",
		);
	});

	test("syncAdrs preserves closing bracket indentation cleanly", () => {
		tempDir = mkdtempSync(join(tmpdir(), "nocrd-docs-sync-"));
		mkdirSync(join(tempDir, "docs", "decisions"), { recursive: true });
		mkdirSync(join(tempDir, "docs", ".vitepress"), { recursive: true });
		writeFileSync(
			join(tempDir, "docs", "decisions", "ADR-001-first.md"),
			"# ADR-001: First Decision\n",
		);
		const configPath = join(tempDir, "docs", ".vitepress", "config.ts");
		writeFileSync(
			configPath,
			[
				"export default {",
				"\t\t\t\t{",
				'\t\t\t\t\ttext: "Architecture Decisions",',
				"\t\t\t\t\titems: [",
				"\t\t\t\t\t\t{",
				'\t\t\t\t\t\t\ttext: "Old",',
				'\t\t\t\t\t\t\tlink: "/decisions/old",',
				"\t\t\t\t\t\t},",
				"\t\t\t\t\t],",
				"\t\t\t\t},",
				"};",
			].join("\n"),
		);

		syncAdrs(tempDir);
		const synced = readFileSync(configPath, "utf-8");
		expect(synced).toContain("\n\t\t\t\t\t],");
		expect(synced).toContain('"ADR-001: First Decision"');
	});
});
