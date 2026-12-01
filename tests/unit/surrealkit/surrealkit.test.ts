/**
 * `surqlize/surrealkit`: the tables of effect-surrealkit's `example` and
 * `members` golden modules as surqlize tables. Each field's type, at runtime
 * and in the types, comes from the generated module; `tsc` fails on any
 * mismatch of the type assertions, and each test checks the SurrealQL or the
 * runtime type alongside.
 */
import { describe, expect, test } from "bun:test";
import type { Layer } from "effect";
import { orm, t } from "surqlize";
import { orm as effectOrm } from "surqlize/effect";
import {
	type FieldOf,
	fromStore,
	fromTable,
	layer,
	type SurrealClient,
} from "surqlize/surrealkit";
import type { Capability, DateTime, RecordId, Surreal } from "surrealdb";
import {
	type Doc,
	DocTable,
	store as example,
	type Person,
	type PersonContent,
	type PersonCreate,
	type PersonId,
	PersonTable,
	type TeamId,
} from "../../fixtures/surrealkit/example";
import {
	type Member,
	type MemberCreate,
	store as members,
} from "../../fixtures/surrealkit/members";
import { testClient } from "../client";

type Equal<A, B> =
	(<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2
		? true
		: false;
const assertType = <T extends true>() => undefined as unknown as T;

const client = await testClient();

describe("a generated table as a surqlize table", () => {
	test("its fields come from the module, none written again", () => {
		const member = fromStore(members).member;
		expect(member.tb).toBe("member");
		const expected = Object.fromEntries(
			Object.entries(member._fields).map(([name, type]) => [
				name,
				type.expected,
			]),
		);
		expect(expected).toEqual({
			id: "RecordId<member>",
			email: "string",
			handle: "string",
			nickname: "Option<string>",
			number: "number",
			profile: "{ bio: string, phone: string, }",
			region: "string",
			salary: "number",
		});
	});

	test("a selected row is the module's row", () => {
		const db = orm(client, fromStore(members));
		const query = db.select("member");
		type Row = (typeof query)["entry"]["infer"];
		assertType<Equal<Row["id"], Member["id"]>>();
		assertType<Equal<Row["profile"]["bio"], Member["profile"]["bio"]>>();
		const profile: Member["profile"] = {} as Row["profile"];
		const back: Row["profile"] = {} as Member["profile"];
		void [profile, back];
		assertType<Equal<Row["nickname"], string | undefined>>();
		assertType<Equal<Row["number"], number>>();
		expect(query.toString()).toContain("SELECT * FROM");
	});

	test("a create takes the module's create input", () => {
		const db = orm(client, fromStore(members));
		const input: MemberCreate = {
			handle: "ada",
			region: "eu",
			number: 1,
			email: "ada@example.com",
			salary: 1,
			profile: { bio: "", phone: "" },
		};
		db.create("member").content(input);
		// @ts-expect-error `handle` is required
		db.create("member").content({ ...input, handle: undefined });
		// A field the database fills in (`DEFAULT`) may be left out.
		const docs = orm(client, fromTable(DocTable));
		docs.create("doc").content({ body: "b", title: "t" });
		const doc: Pick<Doc, "status"> = { status: "open" };
		expect(doc.status).toBe("open");
	});

	test("a generated create input passes to .content() as it is", () => {
		// The module's inputs are deeply readonly: `phones` is a readonly array
		// of readonly objects, and `tags` a `ReadonlySet`.
		const db = orm(client, fromStore(example));
		const input: PersonCreate = {
			name: "Ada",
			email: "ada@example.com",
			bio: null,
			address: { city: "London" },
			score: 50,
			phones: [{ kind: "home" }],
			tags: new Set(["a"]),
		};
		const created = db.create("person").content(input);
		expect(created.toString()).toContain("CONTENT");
		db.upsert("person").content(input);
		db.update("person").content({} as PersonContent);

		// What no write may set is still refused.
		// @ts-expect-error `display` is computed
		db.create("person").content({ ...input, display: 1 });
		// @ts-expect-error `touched_at` is excluded from every write
		db.create("person").content({ ...input, touched_at: {} as DateTime });
		// @ts-expect-error `id` is the create's argument, not data
		db.create("person").content({ ...input, id: {} as PersonId });
		// @ts-expect-error a phone's kind is one of the module's literals
		db.create("person").content({ ...input, phones: [{ kind: "fax" }] });
	});

	test("a field keeps its literal type, its brand and the SDK's classes", () => {
		type Fields = ReturnType<typeof fromTable<typeof PersonTable>>["_fields"];
		assertType<Equal<Fields["role"]["infer"], Person["role"]>>();
		assertType<Equal<Fields["id"]["infer"], PersonId>>();
		assertType<Equal<Fields["created_at"]["infer"], DateTime>>();
		assertType<Equal<Fields["manager"]["infer"], PersonId | undefined>>();
		assertType<Equal<FieldOf<string | null>["infer"], string | null>>();
		expect(true).toBe(true);
	});

	test("a leaf checks by the generated schema", () => {
		const person = fromTable(PersonTable);
		// `name` is `string` with 1 to 80 code points, `score` above 0 and below 100.
		expect(person._fields.name.validate("Ada")).toBe(true);
		expect(person._fields.name.validate("")).toBe(false);
		expect(person._fields.score.validate(50)).toBe(true);
		expect(person._fields.score.validate(100)).toBe(false);
		expect(person._fields.role.validate("owner")).toBe(true);
		expect(person._fields.role.validate("guest")).toBe(false);
	});
});

describe("relations, withFetch() and computed fields", () => {
	const person = fromTable(example.tables.person)
		.withFetch("manager")
		.computed("shout", t.string(), (row) => row.name.uppercase());
	const team = fromTable(example.tables.team);
	const memberOf = fromTable(example.tables.member_of);
	const db = orm(client, person, team, memberOf);

	test("a record link is fetched, and typed as its table's row", () => {
		const query = db.select("person");
		type Row = (typeof query)["entry"]["infer"];
		assertType<Equal<NonNullable<Row["manager"]>["name"], string>>();
		assertType<Equal<Row["shout"], string>>();
		expect(query.toString()).toContain("FETCH manager");
		expect(person.computedStatements(db).join("\n")).toContain(
			"string::uppercase($this.name)",
		);
		// @ts-expect-error a path the table does not have
		fromTable(example.tables.person).withFetch("nope");
	});

	test("a relation table is an edge between the tables it relates", () => {
		expect(memberOf.from).toEqual(["person"]);
		expect(memberOf.to).toEqual(["org", "team"]);
		assertType<
			Equal<(typeof memberOf)["from"], "person" | readonly "person"[]>
		>();
		const relate = db
			.relate("member_of", {} as PersonId, {} as TeamId)
			.set({ role: "lead" });
		expect(relate.toString()).toContain("RELATE");
	});

	test("a graph step reaches the related table", () => {
		const query = db
			.select("person")
			.return(($) => ({ teams: $.out("member_of").out("team") }));
		type Row = (typeof query)["entry"]["infer"];
		assertType<Equal<Row["teams"], RecordId<"team">[]>>();
		expect(query.toString()).toContain("->member_of->team");
	});
});

describe("one layer for both libraries", () => {
	test("layer() adds effect-surrealkit's client to the SDK's layer", () => {
		type Given = Layer.Layer<Surreal | Capability.Transactions, Error>;
		type Composed = ReturnType<
			typeof layer<Surreal | Capability.Transactions, Error, never>
		>;
		assertType<
			Equal<
				Composed,
				Layer.Layer<
					Surreal | Capability.Transactions | SurrealClient,
					Error,
					never
				>
			>
		>();
		const given = {} as Given;
		void given;
		const db = effectOrm(fromStore(members));
		const query = db.execute(db.select("member"));
		type Needs = typeof query extends import("effect").Effect.Effect<
			infer _A,
			infer _E,
			infer R
		>
			? R
			: never;
		assertType<Equal<Needs, Surreal>>();
		expect(typeof layer).toBe("function");
	});
});
