import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	test,
} from "bun:test";
import type { TestDb } from "../helpers/db";
import { onEngine, setupTestDb } from "../helpers/db";

/** What the embedded engine lacks that a test can need. */
export const ENGINE_LACKS = {
	address:
		"the embedded engine has no address, so its connection cannot be dropped",
	secondConnection:
		"the embedded engine has no second connection to the same database",
	signin: "the embedded engine has no network client and no root user",
	cli: "the embedded engine has no address for the CLI to connect to",
} as const;

/**
 * What SurrealDB 4.0, on a 4.x server and in the embedded engine, changed for
 * a test written to 3.x's answers. Each is work left for surqlize on 4.0.
 */
export const SURREALDB_4_CHANGED = {
	fieldChange:
		"SurrealDB 4.0 refuses to change a field of a SCHEMAFULL table that has rows without MIGRATE EXISTING ROWS",
	splitAlias: "SurrealDB 4.0 refuses SPLIT on a field the selection renames",
	splitOrder: "SurrealDB 4.0 orders split rows by a hoisted alias differently",
} as const;

type Rest<T> = T extends (label: string, ...rest: infer R) => unknown
	? R
	: never;

/**
 * `test`, or where `skip` holds a skipped test whose name says `reason`.
 */
export function testUnless(skip: boolean, reason: string) {
	return (label: string, ...rest: Rest<typeof test>) =>
		skip
			? test.skip(`${label} [skipped: ${reason}]`, ...rest)
			: test(label, ...rest);
}

/**
 * `describe`, or where `skip` holds a skipped block whose name says `reason`.
 */
export function describeUnless(skip: boolean, reason: string) {
	return (label: string, ...rest: Rest<typeof describe>) =>
		skip
			? describe.skip(`${label} [skipped: ${reason}]`, ...rest)
			: describe(label, ...rest);
}

/**
 * `test`, or on the embedded engine a skipped test whose name says `reason`:
 * what the test needs that the engine lacks.
 */
export const serverTest = (reason: string) => testUnless(onEngine, reason);

/**
 * `describe`, or on the embedded engine a skipped block whose name says
 * `reason`: what its tests need that the engine lacks.
 */
export const serverDescribe = (reason: string) =>
	describeUnless(onEngine, reason);

export interface WithTestDbOptions {
	/** If true, create a new database for each test. If false (default), share database across all tests in the suite. */
	perTest?: boolean;
	/** Setup function to run after database creation */
	setup?: (testDb: TestDb) => Promise<void>;
}

export function withTestDb(
	optionsOrSetup?: WithTestDbOptions | ((testDb: TestDb) => Promise<void>),
) {
	// Support both old API (just setup function) and new API (options object)
	const options: WithTestDbOptions =
		typeof optionsOrSetup === "function"
			? { setup: optionsOrSetup, perTest: false }
			: { perTest: false, ...optionsOrSetup };

	let testDb: TestDb;

	if (options.perTest) {
		// Create a new database for each test
		beforeEach(async () => {
			testDb = await setupTestDb();
			if (options.setup) {
				await options.setup(testDb);
			}
		});

		afterEach(async () => {
			if (testDb?.cleanup) {
				await testDb.cleanup();
			}
		});
	} else {
		// Share database across all tests in the suite
		beforeAll(async () => {
			testDb = await setupTestDb();
			if (options.setup) {
				await options.setup(testDb);
			}
		});

		afterAll(async () => {
			if (testDb?.cleanup) {
				await testDb.cleanup();
			}
		});
	}

	return () => testDb;
}
