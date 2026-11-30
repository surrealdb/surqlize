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

/**
 * README blocks, by a line of their own, that TypeScript 7 does not yet accept;
 * `bun run test:readme` still checks them with TypeScript 5. TS5114 is reported
 * where an ORM of given tables is related to `Orm` itself, as by `createStore`
 * or an `Orm<[...]>` annotation. Take a line out once its block passes.
 */
const KNOWN_TS7_FAILURES: Record<string, string> = {
	"(row, db: Orm<[typeof post]>)": "TS5114, an ORM's tables",
	'surreal.run("fn::add", [1, 2], { decoder: t.number() })':
		"TS2769, a surqlize type as the SDK's decoder",
	'.changes(db.live("member")': "TS5114, surqlize/effect's ORM",
	"const store = yield* makeStore(db);": "TS5114, surqlize/effect's ORM",
	'createStore(db, { storage: indexedDbStorage("my-app") })':
		"TS5114, an ORM's tables",
};

const blocks = extractBlocks(readReadme()).filter(
	(block) => block.mode !== "illustrative",
);
rmSync(GENERATED_DIR, { recursive: true, force: true });
mkdirSync(GENERATED_DIR, { recursive: true });
for (const block of blocks) {
	const known = Object.entries(KNOWN_TS7_FAILURES).find(([line]) =>
		block.code.includes(line),
	);
	if (known) {
		console.log(
			`README.md:${block.line}: skipped on TypeScript 7 (${known[1]})`,
		);
		continue;
	}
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
