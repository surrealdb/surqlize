import { afterAll, describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { AccessName, Database, Namespace, Uuid } from "surrealdb";
import { SurrealClient } from "surrealdb/promise";
import { __type, orm, session, table, where } from "../../src";
import { defineTable } from "../../src/schema/ddl/define";
import type { AbstractType } from "../../src/types";
import {
	atLeast,
	connectSurreal,
	serverVersion,
	surrealUrl,
	type TestSurreal,
} from "../helpers/db";
import { ENGINE_LACKS, serverDescribe, withTestDb } from "./setup";

/**
 * The types a rule gives `$session`, and the types the `session::` functions
 * return, checked against what a real session holds.
 *
 * Three kinds of session are read, so that both sides of every optional field
 * are seen: a system user in a database, a record user in the same one, and a
 * system user who has selected no namespace or database.
 */

// What a session holds was observed on 3.2.3, so this runs from there.
const observed = atLeast(await serverVersion(), 3, 2);

/** The `session::` functions, by the name each is called. */
const FUNCTIONS = [
	"ac",
	"db",
	"id",
	"ip",
	"ns",
	"origin",
	"rd",
	"token",
] as const;

/** What one session holds: its `$session`, and what each function returns. */
interface Read {
	value: Record<string, unknown>;
	functions: Record<string, unknown>;
}

/** The type a rule is rendered with for `$session`, taken from a rule as it runs. */
function declaredSession(): AbstractType {
	let captured: { [__type]: AbstractType } | undefined;

	const rules = table("rules", {}).permissions({
		select: where((_row, { session }) => {
			captured = session as unknown as { [__type]: AbstractType };
			return session.ac.eq("x");
		}),
	});
	// A rule runs when the schema is rendered
	defineTable(rules);

	if (!captured) throw new Error("The rule did not run");
	return captured[__type];
}

(observed ? serverDescribe(ENGINE_LACKS.signin) : describe.skip)(
	"$session and the session functions against a live server",
	() => {
		const getTestDb = withTestDb({
			setup: async ({ surreal }) => {
				await surreal.query(`
				DEFINE TABLE user SCHEMALESS PERMISSIONS FULL;
				DEFINE ACCESS account ON DATABASE TYPE RECORD
					SIGNIN (SELECT * FROM user WHERE email = $email)
					DURATION FOR SESSION 1h;
				CREATE user:alice SET email = 'alice';
			`);
			},
		});

		const open: TestSurreal[] = [];
		afterAll(async () => {
			await Promise.all(open.map((s) => s.close()));
		});

		/** The system user of the test, which is already in the database. */
		const asSystemUser = () => getTestDb().surreal;

		/** Alice, signed in through the access method, on a new connection. */
		async function asRecordUser(): Promise<TestSurreal> {
			const [namespace, database] = await asSystemUser().query(
				"RETURN session::ns(); RETURN session::db()",
				{ decoder: Schema.Tuple([Schema.String, Schema.String]) },
			);

			const surreal = await SurrealClient.connect(surrealUrl());
			open.push(surreal);
			await surreal.signin({
				namespace: Namespace(namespace),
				database: Database(database),
				access: AccessName("account"),
				variables: { email: "alice" },
			});
			return surreal;
		}

		/** The system user, with no namespace or database selected. */
		async function asBareUser(): Promise<TestSurreal> {
			const surreal = await connectSurreal();
			open.push(surreal);
			return surreal;
		}

		/** Read `$session` and every `session::` function, in one session. */
		async function read(connection: TestSurreal): Promise<Read> {
			const [value] = await connection.query("RETURN $session;", {
				decoder: Schema.Tuple([Schema.Record(Schema.String, Schema.Unknown)]),
			});

			const functions: Record<string, unknown> = {};
			for (const name of FUNCTIONS) {
				[functions[name]] = await connection.query(
					`RETURN session::${name}();`,
				);
			}

			return { value: { ...value }, functions };
		}

		/** Every value is what its declared type says it is. */
		function expectDeclared(result: Read) {
			expect(declaredSession().validate(result.value)).toBe(true);

			// A workable to build the functions against: only their types are read
			const source = orm(asSystemUser()).value(1);

			for (const name of FUNCTIONS) {
				const type = session[name](source)[__type];
				expect(type.validate(result.functions[name]), name).toBe(true);
			}
		}

		test("a system user in a database", async () => {
			const result = await read(asSystemUser());
			expectDeclared(result);

			expect(result.value.id).toBeInstanceOf(Uuid);
			expect(result.functions.id).toBeInstanceOf(Uuid);
			// No access method, no record and no session duration: absent, not empty
			expect(result.functions.ac).toBeUndefined();
			expect(result.functions.rd).toBeUndefined();
			expect(result.value.exp).toBeUndefined();
			// What it signed in with
			expect(result.functions.token).toBeObject();
			expect(result.value.tk).toBeObject();
		});

		test("a record user", async () => {
			const result = await read(await asRecordUser());
			expectDeclared(result);

			expect(result.value.id).toBeInstanceOf(Uuid);
			expect(result.functions.id).toBeInstanceOf(Uuid);
			expect(result.functions.ac).toBe("account");
			expect(String(result.functions.rd)).toBe("user:alice");
			expect(Number.isInteger(result.value.exp)).toBe(true);
			expect(result.functions.token).toBeObject();
			expect(result.value.tk).toBeObject();
		});

		test("a system user with no namespace or database selected", async () => {
			const result = await read(await asBareUser());
			expectDeclared(result);

			// Absent until one is selected
			expect(result.functions.ns).toBeUndefined();
			expect(result.functions.db).toBeUndefined();
			expect(result.value.ns).toBeUndefined();
			expect(result.value.db).toBeUndefined();
		});
	},
);
