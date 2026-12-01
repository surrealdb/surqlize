/**
 * Type-checks the type tests and the README's checked blocks with TypeScript 7
 * (`typescript-native`), against the built package as a project that installs
 * surqlize sees it: `surqlize` resolves to `dist/` (see `tsconfig.ts7.json`),
 * so run `bun run build` first. `bun run type-check` checks the same files
 * against the source with TypeScript 5.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	GENERATED_DIR,
	REPO_ROOT,
	readReadme,
	wrapBlock,
} from "../tests/readme/check";
import { extractBlocks } from "../tests/readme/extract";

const blocks = extractBlocks(readReadme()).filter(
	(block) => block.mode !== "illustrative",
);
rmSync(GENERATED_DIR, { recursive: true, force: true });
mkdirSync(GENERATED_DIR, { recursive: true });
for (const block of blocks) {
	writeFileSync(
		join(GENERATED_DIR, `block-${block.index}.ts`),
		wrapBlock(block),
	);
}

try {
	const tsc = Bun.spawnSync(
		[
			process.execPath,
			join(REPO_ROOT, "node_modules/typescript-native/bin/tsc"),
			"--noEmit",
			"-p",
			join(REPO_ROOT, "tsconfig.ts7.json"),
		],
		{ cwd: REPO_ROOT, stdout: "inherit", stderr: "inherit" },
	);
	process.exitCode = tsc.exitCode ?? 1;
} finally {
	rmSync(GENERATED_DIR, { recursive: true, force: true });
}
