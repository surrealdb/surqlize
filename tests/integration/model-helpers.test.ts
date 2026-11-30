/**
 * Model helpers on the test target: a class bound to a table with
 * `table.model()` and `attach()`, its static queries through `db.model(tb)`,
 * and records that select, update and delete themselves, through the Promise
 * API and `surqlize/effect`. A model inherits the table's `withFetch()`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ManagedRuntime } from "effect";
import { BoundQuery, RecordId, Surreal } from "surrealdb";
import { type HydrationInput, orm, t, table } from "../../src";
import { orm as effectOrm } from "../../src/effect";
import {
	connectSurreal,
	useFreshDatabase as freshDatabase,
	onEngine,
	surrealLayer,
} from "../helpers/db";
import { withTestDb } from "./setup";

const team = table("team", { name: t.string() });
const member = table("member", {
	name: t.string(),
	email: t.string(),
	team: t.record("team"),
}).withFetch("team");

class Member extends member.model() {
	static hydrate(record: HydrationInput<typeof member.schema>) {
		return Object.assign(new Member(), record);
	}

	get greeting() {
		return `Hello, ${this.name}`;
	}

	rename(name: string) {
		return this.update().set({ name });
	}

	static byEmail(email: string) {
		// biome-ignore lint/complexity/noThisInStatic: the bound class selects through its own ORM.
		return this.select().where((row) => row.email.eq(email));
	}
}

const members = member.attach(Member);

const SETUP = /* surql */ `
	CREATE team:core SET name = "Core";
	CREATE member:ada SET name = "Ada", email = "ada@example.com", team = team:core;
	CREATE member:grace SET name = "Grace", email = "grace@example.com", team = team:core;
`;

describe("model helpers on the Promise API", () => {
	const getTestDb = withTestDb({
		setup: async ({ surreal }) => {
			await surreal.query(SETUP);
		},
	});

	test("static queries read instances bound to the ORM, with the table's fetch", async () => {
		const db = orm(getTestDb().surreal, team, members);
		const Members = db.model("member");
		const [ada] = await Members.byEmail("ada@example.com");
		expect(ada).toBeInstanceOf(Member);
		expect(ada?.greeting).toBe("Hello, Ada");
		expect(ada?.$orm).toBe(db);
		// The model inherits the table's withFetch("team").
		expect(ada?.team).toEqual({
			id: new RecordId("team", "core"),
			name: "Core",
		});
	});

	test("a record updates, selects and deletes itself", async () => {
		const db = orm(getTestDb().surreal, team, members);
		const grace = await db.model("member").select().where({ name: "Grace" });
		const record = grace[0]!;

		const [renamed] = await record.rename("Grace Hopper");
		expect(renamed?.name).toBe("Grace Hopper");
		expect(renamed?.$orm).toBe(db);

		const [again] = await record.select();
		expect(again?.name).toBe("Grace Hopper");

		await record.delete();
		expect(await db.select(new RecordId("member", "grace"))).toEqual([]);
	});

	test("a record read in a transaction moves to the ORM when it commits", async () => {
		const db = orm(getTestDb().surreal, team, members);
		const kept = await db.transaction(async (tx) => {
			const Members = tx.model("member");
			const [ada] = await Members.byEmail("ada@example.com");
			expect(ada?.$orm as unknown).toBe(tx);
			return ada!;
		});
		expect(kept.$orm).toBe(db);
		const [again] = await kept.select();
		expect(again?.name).toBe("Ada");

		const tx = await db.transaction();
		const [inside] = await tx.model("member").byEmail("ada@example.com");
		await tx.cancel();
		expect(() => inside?.$orm).toThrow("completed or cancelled transaction");
	});

	test("a write takes the record's data, not its methods", async () => {
		const db = orm(getTestDb().surreal, team, members);
		const Members = db.model("member");
		const [created] = await Members.create().content({
			name: "Linus",
			email: "linus@example.com",
			team: new RecordId("team", "core"),
		});
		expect(created).toBeInstanceOf(Member);
		expect(created?.greeting).toBe("Hello, Linus");
		await created?.delete();
	});
});

describe("model helpers on surqlize/effect", () => {
	const db = effectOrm(team, members);
	const makeRuntime = (namespace: string, database: string) =>
		ManagedRuntime.make(surrealLayer({ namespace, database }));
	let runtime: ReturnType<typeof makeRuntime>;
	let cleanup: () => Promise<void>;

	beforeAll(async () => {
		if (onEngine) {
			runtime = makeRuntime("model_helpers", "model_helpers");
			cleanup = () => runtime.dispose();
		} else {
			const admin = await connectSurreal();
			const { namespace, database } = await freshDatabase(
				admin,
				"model_helpers",
			);
			runtime = makeRuntime(namespace, database);
			cleanup = async () => {
				await runtime.dispose();
				await admin.query(`REMOVE NAMESPACE ${namespace}`);
				await admin.close();
			};
		}
		await runtime.runPromise(
			Surreal.use((surreal) => surreal.query(new BoundQuery(SETUP))),
		);
	});

	afterAll(() => cleanup());

	test("a model's queries and a record's own run with db.execute", async () => {
		const Members = db.model("member");
		const [ada] = await runtime.runPromise(
			db.execute(Members.byEmail("ada@example.com")),
		);
		expect(ada).toBeInstanceOf(Member);
		expect(ada?.team.name).toBe("Core");

		const [renamed] = await runtime.runPromise(
			db.execute(ada!.rename("Ada Lovelace")),
		);
		expect(renamed?.name).toBe("Ada Lovelace");
		const [again] = await runtime.runPromise(db.execute(ada!.select()));
		expect(again?.greeting).toBe("Hello, Ada Lovelace");
	});
});
