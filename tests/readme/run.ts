/**
 * Runs the README's `run` blocks against a SurrealDB server, after the harness
 * has type-checked them. A block is written as a module of its own, as
 * `wrapBlock` wraps it for the compiler, and imported: it passes when it
 * finishes without throwing.
 *
 * The module lives in a directory of its own, outside the repository, so each
 * import is resolved here first: `surqlize` and `surqlize/effect` to the
 * library source, as the compiler resolves them, the prelude to its file, and
 * any other package from the repository's `node_modules`.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { REPO_ROOT, wrapBlock } from "./check";
import type { ReadmeBlock } from "./extract";

const SOURCES: Record<string, string> = {
	"../prelude.ts": resolve(import.meta.dir, "prelude.ts"),
	surqlize: resolve(REPO_ROOT, "src/index.ts"),
	"surqlize/effect": resolve(REPO_ROOT, "src/effect/index.ts"),
};

/** Where `specifier`, imported by a README block, is loaded from. */
function resolveSpecifier(specifier: string): string {
	return SOURCES[specifier] ?? Bun.resolveSync(specifier, REPO_ROOT);
}

/** The block as a module that runs on its own. */
export function runnableSource(block: ReadmeBlock): string {
	return wrapBlock(block)
		.split("\n")
		.map((line) =>
			/^import\s/.test(line)
				? line.replace(
						/from\s+"([^"]+)"/,
						(_match, specifier: string) =>
							`from ${JSON.stringify(resolveSpecifier(specifier))}`,
					)
				: line,
		)
		.join("\n");
}

/** Run `block`: it rejects with what the block threw. */
export async function runBlock(block: ReadmeBlock): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "surqlize-readme-"));
	const file = join(dir, `block-${block.index}.ts`);
	writeFileSync(file, runnableSource(block));
	try {
		await import(file);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
