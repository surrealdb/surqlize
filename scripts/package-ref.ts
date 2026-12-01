/**
 * `bun run package-ref <commit> [--tag <name>]`: the built `surqlize` package at the root of a
 * commit of its own, so that Bun and pnpm install it from git with no build step and no build
 * allowance.
 *
 * From a clean clone of this repository at that commit it installs from the lockfile with no
 * scripts, builds `dist/` with `bun run build`, drops the manifest's scripts and development
 * dependencies, and packs the package with `bun pm pack --ignore-scripts`. It then writes, in
 * this repository's object store, a commit with no parent whose tree is exactly the packed
 * package: the contents of the tarball's `package/` folder. It prints that commit.
 *
 * It refuses a packed manifest with scripts, development dependencies, or a dependency that does
 * not resolve from npm (`workspace:`, `file:`, `link:` or a path). With `--tag <name>` it tags the
 * commit locally, and refuses a name that is not one of the two `refNames` gives, or that is a
 * tag already, here or on `origin`: a tag never moves. It never pushes.
 *
 * A project that builds surqlize from source keeps installing a branch or commit of this
 * repository: its `prepare` script builds `dist/`.
 */
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");

/**
 * The two names a package ref may have: `surqlize-<version>` for a released alpha, and
 * `surqlize-<version>-<12-hex commit>` for a commit not yet released.
 */
export const refNames = (version: string, commit: string) => ({
	released: `surqlize-${version}`,
	unreleased: `surqlize-${version}-${commit.slice(0, 12)}`,
});

/** Whether a tag is one of the two names for that version and commit. */
export const isRefName = (
	name: string,
	version: string,
	commit: string,
): boolean => {
	if (!/^[0-9a-f]{40}$/.test(commit)) return false;
	const names = refNames(version, commit);
	return name === names.released || name === names.unreleased;
};

const notFromNpm = /^(workspace:|file:|link:|portal:|\.{0,2}\/|~\/)/;

/**
 * What is wrong with the manifest of a package ref: any script, development dependencies, or a
 * dependency of any kind whose specifier does not resolve from npm. Empty when nothing is.
 */
export const manifestProblems = (manifest: unknown): readonly string[] => {
	if (typeof manifest !== "object" || manifest === null)
		return ["the manifest is not an object"];
	const problems: string[] = [];
	const scripts: unknown = Reflect.get(manifest, "scripts");
	if (typeof scripts === "object" && scripts !== null) {
		for (const name of Object.keys(scripts))
			problems.push(`scripts.${name} is kept`);
	}
	if (Reflect.has(manifest, "devDependencies"))
		problems.push("devDependencies are kept");
	for (const field of [
		"dependencies",
		"peerDependencies",
		"optionalDependencies",
	]) {
		problems.push(...dependencyProblems(field, Reflect.get(manifest, field)));
	}
	return problems;
};

/** The dependencies of one field whose specifiers do not resolve from npm. */
const dependencyProblems = (field: string, entries: unknown): string[] => {
	if (typeof entries !== "object" || entries === null) return [];
	return Object.entries(entries)
		.filter(
			([, specifier]) =>
				typeof specifier !== "string" || notFromNpm.test(specifier),
		)
		.map(
			([name, specifier]) =>
				`${field}.${name} is ${String(specifier)}, not from npm`,
		);
};

/** The manifest packed into a ref: surqlize's, without its scripts and development dependencies. */
export const refManifest = (
	manifest: Record<string, unknown>,
): Record<string, unknown> => {
	const { scripts: _scripts, devDependencies: _dev, ...rest } = manifest;
	return rest;
};

/** The arguments: a commit, and a tag to give it if `--tag` names one. */
export const parseArgs = (
	args: readonly string[],
): { readonly ref: string; readonly tag: string | undefined } | undefined => {
	const tagAt = args.indexOf("--tag");
	const tag = tagAt >= 0 ? args[tagAt + 1] : undefined;
	if (tagAt >= 0 && (tag === undefined || tag.startsWith("--")))
		return undefined;
	const rest = args.filter(
		(_arg, index) => index !== tagAt && (tagAt < 0 || index !== tagAt + 1),
	);
	if (rest.length !== 1 || rest[0]?.startsWith("--")) return undefined;
	return { ref: rest[0] as string, tag };
};

/** A refusal or a failed step, after its message is printed: the script exits with its code. */
class Stop extends Error {
	constructor(readonly code: number) {
		super(`exit ${code}`);
	}
}

const run = (
	command: readonly string[],
	cwd: string,
	env: Record<string, string | undefined> = {},
): string => {
	const result = Bun.spawnSync([...command], {
		cwd,
		env: { ...process.env, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) {
		console.error(`package-ref  ${command.join(" ")} failed`);
		console.error(result.stdout.toString());
		console.error(result.stderr.toString());
		throw new Stop(1);
	}
	return result.stdout.toString().trim();
};

const tagExists = (name: string): boolean => {
	const local = Bun.spawnSync(
		["git", "rev-parse", "-q", "--verify", `refs/tags/${name}`],
		{
			cwd: root,
		},
	);
	if (local.exitCode === 0) return true;
	const remote = Bun.spawnSync(
		["git", "ls-remote", "--tags", "origin", `refs/tags/${name}`],
		{
			cwd: root,
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	if (remote.exitCode !== 0) {
		console.error(
			"package-ref  origin cannot be read, so the tag cannot be checked",
		);
		throw new Stop(2);
	}
	return remote.stdout.toString().trim().length > 0;
};

const main = (args: readonly string[]): void => {
	const parsed = parseArgs(args);
	if (parsed === undefined) {
		console.error("usage: bun run package-ref <commit> [--tag <name>]");
		throw new Stop(2);
	}
	const { ref, tag } = parsed;
	const commit = run(["git", "rev-parse", "--verify", `${ref}^{commit}`], root);

	const work = mkdtempSync(join(tmpdir(), "surqlize-package-ref-"));
	try {
		const clone = join(work, "clone");
		run(["git", "clone", "--quiet", "--no-checkout", root, clone], work);
		run(["git", "checkout", "--quiet", "--detach", commit], clone);
		const manifest = JSON.parse(
			readFileSync(join(clone, "package.json"), "utf8"),
		);
		const version: string = manifest.version;
		if (tag !== undefined) {
			if (!isRefName(tag, version, commit)) {
				const names = refNames(version, commit);
				console.error(
					`package-ref  ${tag} is neither ${names.released} nor ${names.unreleased}`,
				);
				throw new Stop(2);
			}
			if (tagExists(tag)) {
				console.error(
					`package-ref  the tag ${tag} exists already; a tag never moves`,
				);
				throw new Stop(2);
			}
		}

		run(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], clone);
		run(["bun", "run", "build"], clone);
		writeFileSync(
			join(clone, "package.json"),
			`${JSON.stringify(refManifest(manifest), null, "\t")}\n`,
		);
		const packed = join(work, "packed");
		mkdirSync(packed);
		run(
			[
				"bun",
				"pm",
				"pack",
				"--ignore-scripts",
				"--quiet",
				"--destination",
				packed,
			],
			clone,
		);
		const tarball = readdirSync(packed).find((file) => file.endsWith(".tgz"));
		if (tarball === undefined) {
			console.error("package-ref  bun pm pack wrote no tarball");
			throw new Stop(1);
		}
		const unpacked = join(work, "unpacked");
		mkdirSync(unpacked);
		run(["tar", "-xzf", join(packed, tarball), "-C", unpacked], work);
		const tree = join(unpacked, "package");
		const problems = manifestProblems(
			JSON.parse(readFileSync(join(tree, "package.json"), "utf8")),
		);
		if (problems.length > 0) {
			for (const problem of problems) console.error(`package-ref  ${problem}`);
			throw new Stop(1);
		}

		const index = {
			GIT_DIR: run(
				["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
				root,
			),
			GIT_WORK_TREE: tree,
			GIT_INDEX_FILE: join(work, "index"),
		};
		run(["git", "add", "--all", "--force", "."], tree, index);
		const treeId = run(["git", "write-tree"], tree, index);
		const message = `surqlize ${version}, built from ${commit}`;
		const refCommit = run(["git", "commit-tree", treeId, "-m", message], root);
		if (tag !== undefined) run(["git", "tag", tag, refCommit], root);
		console.log(`package-ref  ${message}`);
		if (tag !== undefined) console.log(`package-ref  tagged ${tag}`);
		console.log(refCommit);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
};

if (import.meta.main) {
	try {
		main(process.argv.slice(2));
	} catch (error) {
		if (!(error instanceof Stop)) throw error;
		process.exitCode = error.code;
	}
}
