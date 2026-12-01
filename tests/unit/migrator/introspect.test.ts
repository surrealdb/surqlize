import { describe, expect, test } from "bun:test";
import { OrmError } from "../../../src/error";
import { introspect } from "../../../src/migrator/introspect";
import type { AnyConnection } from "../../../src/query/request";

/** A connection that answers each `INFO FOR` statement from `answers`. */
function answering(answers: Record<string, unknown>): AnyConnection {
	const query = async (text: string) => {
		if (!(text in answers)) throw new Error(`unexpected query: ${text}`);
		return [answers[text]];
	};
	return { query } as unknown as AnyConnection;
}

/** `INFO FOR DB` of SurrealDB 4.0: keys beside the definitions, such as `compatibility`. */
const dbInfo = {
	accesses: {},
	analyzers: {},
	apis: {},
	compatibility: 4,
	extensions: {},
	functions: {},
	params: {},
	sequences: {},
	tables: {
		user: "DEFINE TABLE user TYPE NORMAL SCHEMAFULL PERMISSIONS NONE",
	},
	users: {},
};

describe("introspect", () => {
	test("reads a table whose INFO answers SurrealDB 4.0's migrations state beside its definitions", async () => {
		const current = await introspect(
			answering({
				"INFO FOR DB;": dbInfo,
				"INFO FOR TABLE user;": {
					events: {},
					fields: {
						name: "DEFINE FIELD name ON user TYPE string PERMISSIONS FULL",
					},
					indexes: {},
					lives: {},
					migrations: { generation: 2, guaranteed: [], migrations: [] },
					tables: {},
				},
			}),
		);

		expect(current.tables.user?.fields).toEqual({
			name: "DEFINE FIELD name ON user TYPE string PERMISSIONS FULL",
		});
		expect(current.tables.user?.definition).toBe(dbInfo.tables.user);
	});

	test("still refuses a definition it reads that is not a statement", async () => {
		const reading = introspect(
			answering({
				"INFO FOR DB;": dbInfo,
				"INFO FOR TABLE user;": { fields: { name: 1 } },
			}),
		);

		await expect(reading).rejects.toBeInstanceOf(OrmError);
	});
});
