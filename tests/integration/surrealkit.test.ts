/**
 * `surqlize/surrealkit`: surqlize's tables built from a module that
 * effect-surrealkit generated, with its schema applied from the `.surql` the
 * module was compiled from, and effect-surrealkit's statements and surqlize's
 * queries in one transaction, through `surqlize/effect` and the Promise API.
 *
 * The fixtures are effect-surrealkit's own: its `members` golden module and
 * `members.surql`, and its `example` golden module (`person`, `team` and the
 * `member_of` relation), whose tables are left schemaless here.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Exit, ManagedRuntime } from "effect";
import { create, param } from "effect-surrealkit/statement";
import { BoundQuery, DateTime, RecordId, Surreal } from "surrealdb";
import { orm, t } from "../../src";
import { orm as effectOrm } from "../../src/effect";
import {
	fromStore,
	fromTable,
	layer,
	SurrealClient,
} from "../../src/surrealkit";
import { store as example } from "../fixtures/surrealkit/example";
import {
	MemberCreate,
	type MemberCreate as MemberInput,
	MemberTable,
	store as members,
} from "../fixtures/surrealkit/members";
import {
	connectSurreal,
	useFreshDatabase as freshDatabase,
	onEngine,
	surrealLayer,
} from "../helpers/db";
import { withTestDb } from "./setup";

const SCHEMA = readFileSync(
	join(import.meta.dir, "../fixtures/surrealkit/members/members.surql"),
	"utf8",
);

/** effect-surrealkit's statement: `CREATE ONLY member CONTENT $member`. */
const createMember = create(MemberTable)
	.content(param("member", MemberCreate))
	.build("createMember");

const member = (handle: string, number: number): MemberInput => ({
	handle,
	region: "eu",
	number,
	email: `${handle}@example.com`,
	salary: 100,
	profile: { bio: `bio of ${handle}`, phone: "000" },
});

const tables = fromStore(members);

describe("surqlize/surrealkit on surqlize/effect", () => {
	const db = effectOrm(tables);
	const makeRuntime = (namespace: string, database: string) =>
		ManagedRuntime.make(layer(surrealLayer({ namespace, database })));
	let runtime: ReturnType<typeof makeRuntime>;
	const run = <A, E>(
		program: Effect.Effect<
			A,
			E,
			ManagedRuntime.ManagedRuntime.Services<typeof runtime>
		>,
	) => runtime.runPromiseExit(program);

	beforeAll(async () => {
		if (onEngine) {
			runtime = makeRuntime("surrealkit", "surrealkit");
		} else {
			const admin = await connectSurreal();
			const { namespace, database } = await freshDatabase(admin, "surrealkit");
			await admin.close();
			runtime = makeRuntime(namespace, database);
		}
		// The schema, as SurrealKit applies it: the `.surql` the module came from.
		await runtime.runPromise(
			Effect.flatMap(Effect.service(Surreal), (surreal) =>
				surreal.query(new BoundQuery(SCHEMA)),
			),
		);
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	test("the schema comes from the .surql, and both libraries write and read it", async () => {
		const exit = await run(
			Effect.gen(function* () {
				const kit = yield* SurrealClient;
				const created = yield* db.execute(
					db.create("member", "ada").content(member("ada", 1)),
				);
				const viaKit = yield* kit.run(createMember, {
					member: member("grace", 2),
				});
				const rows = yield* db.execute(db.select("member").orderBy("number"));
				return { created, viaKit, rows };
			}),
		);
		expect(Exit.isSuccess(exit)).toBe(true);
		if (!Exit.isSuccess(exit)) return;
		const { created, viaKit, rows } = exit.value;
		expect(String(created[0]?.id)).toBe("member:ada");
		expect(viaKit.handle).toBe("grace");
		expect(rows.map((row) => row.handle)).toEqual(["ada", "grace"]);
		expect(rows[1]?.profile.bio).toBe("bio of grace");
	});

	test("a filter and a projection on the generated fields", async () => {
		const exit = await run(
			db.execute(
				db
					.select("member")
					.where(($) => $.region.eq("eu"))
					.orderBy("number")
					.return(($) => ({ handle: $.handle, number: $.number })),
			),
		);
		expect(Exit.isSuccess(exit)).toBe(true);
		if (Exit.isSuccess(exit))
			expect(exit.value.map((row) => row.number)).toEqual([1, 2]);
	});

	test("in one transaction, a statement and a query both commit", async () => {
		const exit = await run(
			db.transaction((tx) =>
				Effect.gen(function* () {
					yield* db.execute(
						db.create("member", "hopper").content(member("hopper", 3)),
						tx,
					);
					return yield* tx.execute(createMember, {
						member: member("lovelace", 4),
					});
				}),
			),
		);
		expect(Exit.isSuccess(exit)).toBe(true);
		const rows = await runtime.runPromise(
			db.execute(db.select("member").where(($) => $.number.gte(3))),
		);
		expect(rows.map((row) => row.handle).sort()).toEqual([
			"hopper",
			"lovelace",
		]);
	});

	test("in one transaction, a statement that fails rolls the query back", async () => {
		const exit = await run(
			db.transaction((tx) =>
				Effect.gen(function* () {
					yield* db.execute(
						db.create("member", "turing").content(member("turing", 5)),
						tx,
					);
					// `ada` is taken: the unique index on `handle` refuses it.
					return yield* tx.execute(createMember, {
						member: member("ada", 6),
					});
				}),
			),
		);
		expect(Exit.isFailure(exit)).toBe(true);
		const rows = await runtime.runPromise(
			db.execute(db.select("member").where(($) => $.number.gte(5))),
		);
		expect(rows).toEqual([]);
	});

	test("in one transaction, a query that fails rolls the statement back", async () => {
		const exit = await run(
			db.transaction((tx) =>
				Effect.gen(function* () {
					yield* tx.execute(createMember, { member: member("knuth", 7) });
					// `grace` is taken.
					return yield* db.execute(
						db.create("member", "dijkstra").content(member("grace", 8)),
						tx,
					);
				}),
			),
		);
		expect(Exit.isFailure(exit)).toBe(true);
		const rows = await runtime.runPromise(
			db.execute(db.select("member").where(($) => $.number.gte(7))),
		);
		expect(rows).toEqual([]);
	});
});

describe("surqlize/surrealkit on the Promise API", () => {
	const getTestDb = withTestDb({
		setup: async ({ surreal }) => {
			await surreal.query(new BoundQuery(SCHEMA));
		},
	});
	const db = () => orm(getTestDb().surreal, tables);

	test("a statement and a query commit together", async () => {
		await db().transaction(async (tx) => {
			await tx.create("member", "ada").content(member("ada", 1));
			await tx.surreal.execute(createMember, [{ member: member("grace", 2) }]);
		});
		const rows = await db().select("member").orderBy("number");
		expect(rows.map((row) => row.handle)).toEqual(["ada", "grace"]);
	});

	test("a statement that fails rolls the query back", async () => {
		const attempt = db().transaction(async (tx) => {
			await tx.create("member", "turing").content(member("turing", 3));
			await tx.surreal.execute(createMember, [{ member: member("ada", 4) }]);
		});
		await expect(attempt).rejects.toBeDefined();
		const rows = await db()
			.select("member")
			.where(($) => $.number.gte(3));
		expect(rows).toEqual([]);
	});
});

describe("relations, withFetch() and computed fields on generated tables", () => {
	const person = fromTable(example.tables.person)
		.withFetch("manager")
		.computed("shout", t.string(), (row) => row.name.uppercase());
	const team = fromTable(example.tables.team);
	const memberOf = fromTable(example.tables.member_of);
	const getTestDb = withTestDb({});
	const db = () => orm(getTestDb().surreal, person, team, memberOf);

	const now = () => DateTime.now();
	const personRow = (name: string) => ({
		address: { city: "London" },
		bio: null,
		created_at: now(),
		email: `${name}@example.com`,
		name,
		phones: [],
		role: "member" as const,
		score: 50,
		tags: new Set<string>(),
		touched_at: now(),
		updated_at: now(),
	});

	test("a record link is fetched, a computed field computed, a relation related", async () => {
		await db().defineComputed();
		await getTestDb().surreal.query(
			new BoundQuery(
				"CREATE person:boss CONTENT $boss; CREATE person:ada CONTENT $ada; CREATE team:core SET name = 'Core'",
				{
					boss: personRow("Boss"),
					ada: { ...personRow("Ada"), manager: new RecordId("person", "boss") },
				},
			),
		);
		const ada = await db().select(new RecordId("person", "ada")).only();
		expect(ada?.manager?.name).toBe("Boss");
		expect(ada?.shout).toBe("ADA");

		await db()
			.relate(
				"member_of",
				new RecordId("person", "ada"),
				new RecordId("team", "core"),
			)
			.set({ role: "lead", since: now() });
		const teams = await db()
			.select("person")
			.where(($) => $.name.eq("Ada"))
			.return(($) => ({ teams: $.out("member_of").out("team") }));
		expect(teams[0]?.teams).toEqual([new RecordId("team", "core")]);
	});
});
