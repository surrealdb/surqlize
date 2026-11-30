import { describe, expect, test } from "bun:test";
import { RecordId } from "surrealdb";
import {
	__display,
	__type,
	displayContext,
	expr,
	type Orm,
	orm,
	t,
	table,
} from "../../../src";
import { schemaStatements } from "../../../src/schema/ddl/define";
import { generateSchema } from "../../../src/schema/ddl/generate";
import { testClient } from "../client";

const client = await testClient();

// Compile-time equality assertion helper.
type Equal<A, B> =
	(<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2
		? true
		: false;
const assertType = <_T extends true>() => {};

const post = table("post", { title: t.string(), author: t.record("user") });

const user = table("user", { first: t.string(), last: t.string() })
	.computed("fullName", t.string(), (row) => row.first.concat(" ", row.last))
	.computed("postCount", t.number(), (row, db: Orm<[typeof post]>) =>
		db
			.select("post")
			.where((p) => p.author.eq(row.id))
			.return((p) => p.id)
			.wrap()
			.len(),
	);

const db = orm(client, user, post);

describe("TableSchema.computed()", () => {
	test("adds the field to the row schema, typed as declared", () => {
		expect(user.fields.fullName.name).toBe("string");
		expect(user.fields.postCount.name).toBe("number");
		expect(user.computedFields).toEqual(["fullName", "postCount"]);
		expect(user.fields.first.name).toBe("string");
	});

	test("does not mutate the table it was called on", () => {
		const base = table("thing", { a: t.string() });
		const derived = base.computed("b", t.string(), (row) => row.a);
		expect(base.computedFields).toEqual([]);
		expect(derived.computedFields).toEqual(["b"]);
		expect("b" in base._fields).toBe(false);
	});

	test("rejects a name that is already in use", () => {
		const base = table("thing", { a: t.string() });
		expect(() =>
			// @ts-expect-error `a` already exists on the table.
			base.computed("a", t.string(), (row) => row.a),
		).toThrow('Field "a" is already defined on table "thing"');
		expect(() =>
			// @ts-expect-error `id` is reserved.
			base.computed("id", t.string(), (row) => row.a),
		).toThrow("already defined");
		expect(() =>
			base
				.computed("b", t.string(), (row) => row.a)
				// @ts-expect-error `b` is already computed.
				.computed("b", t.string(), (row) => row.a),
		).toThrow("already defined");
	});

	test("the expression is rendered against $this", () => {
		const [fullName] = user.computedStatements(db);
		expect(fullName).toBe(
			'DEFINE FIELD OVERWRITE fullName ON TABLE user COMPUTED (string::concat($this.first, " ", $this.last))',
		);
	});

	test("subqueries refer to the computed row as $parent, with values inlined", () => {
		const [, postCount] = user.computedStatements(db);
		expect(postCount).toBe(
			"DEFINE FIELD OVERWRITE postCount ON TABLE user COMPUTED (array::len(((SELECT VALUE $this.id FROM post WHERE $this.author = $parent.id))))",
		);
		expect(postCount).toContain("$parent.id");
		expect(postCount).not.toMatch(/\$_v\d/);
	});

	test("a raw SurrealQL expression renders without the ORM", () => {
		const member = table("member", { grants: t.array(t.string()) }).computed(
			"permissions",
			t.array(t.string()),
			expr(" array::distinct($this.grants) "),
		);
		expect(member.computedFields).toEqual(["permissions"]);
		expect(member.computedStatements(db)).toEqual([
			"DEFINE FIELD OVERWRITE permissions ON TABLE member COMPUTED array::distinct($this.grants)",
		]);
		expect(schemaStatements(member).map((s) => s.sql)).toEqual([
			"DEFINE TABLE member TYPE NORMAL SCHEMAFULL;",
			"DEFINE FIELD grants ON TABLE member TYPE array<string>;",
			"DEFINE FIELD permissions ON TABLE member COMPUTED array::distinct($this.grants);",
		]);
	});

	test("computed fields follow the table's other fields in its schema statements", () => {
		const statements = schemaStatements(user, { tables: { post } });
		expect(statements.map((s) => s.name)).toEqual([
			"user",
			"user.first",
			"user.last",
			"user.fullName",
			"user.postCount",
		]);
		// Each once, as COMPUTED, and never as a typed field.
		expect(statements[3]?.sql).toBe(
			`DEFINE FIELD fullName ON TABLE user COMPUTED (string::concat($this.first, " ", $this.last));`,
		);
		expect(statements[4]?.sql).toStartWith(
			"DEFINE FIELD postCount ON TABLE user COMPUTED (array::len(((SELECT VALUE",
		);
		expect(statements[4]?.sql).toContain("FROM post WHERE");
	});

	test("generateSchema defines each computed field once, with the schema's mode", () => {
		const fields = (mode?: "if-not-exists") =>
			generateSchema(db, { mode })
				.statements.filter((s) => s.name.startsWith("user."))
				.map((s) => s.sql);
		expect(fields()).toEqual([
			"DEFINE FIELD OVERWRITE first ON TABLE user TYPE string;",
			"DEFINE FIELD OVERWRITE last ON TABLE user TYPE string;",
			...user.computedStatements(db).map((sql) => `${sql};`),
		]);
		expect(fields("if-not-exists").at(-1)).toStartWith(
			"DEFINE FIELD IF NOT EXISTS postCount ON TABLE user COMPUTED (",
		);
	});

	test("a table without computed fields has no statements", () => {
		expect(post.computedStatements(db)).toEqual([]);
	});

	test("validates a row that carries its computed values", () => {
		const parsed = user.schema.parse({
			id: new RecordId("user", "a"),
			first: "A",
			last: "B",
			fullName: "A B",
			postCount: 1,
		});
		expect(parsed.fullName).toBe("A B");
		expect(() =>
			user.schema.parse({
				id: new RecordId("user", "a"),
				first: "A",
				last: "B",
			}),
		).toThrow();
	});
});

describe("computed fields are read-only", () => {
	test("are present in the select type", () => {
		const q = db.select("user");
		type Row = (typeof q)["type"][number];
		assertType<Equal<Row["fullName"], string>>();
		assertType<Equal<Row["postCount"], number>>();
		assertType<Equal<Row["first"], string>>();
	});

	test("cannot be written", () => {
		db.create("user").set({ first: "A", last: "B" });
		// @ts-expect-error computed fields are not part of the input.
		db.create("user").set({ fullName: "x" });
		// @ts-expect-error computed fields are not part of the input.
		db.update("user", "a").set({ postCount: 1 });
		// @ts-expect-error computed fields are not part of the input.
		db.update("user", "a").merge({ fullName: "x" });
		// @ts-expect-error computed fields are not part of the input.
		db.upsert("user", "a").content({ fullName: "x" });
		db.create("user").content({ first: "A", last: "B" });
		db.update("user", "a").merge({ first: "A" });
		// @ts-expect-error computed fields are not part of the input.
		db.insert("user").onDuplicate({ fullName: "x" });
	});

	test("can be referenced in expressions", () => {
		const q = db.select("user").where((u) => u.postCount.gt(1));
		const ctx = displayContext();
		expect(q[__display](ctx)).toContain("$this.postCount >");
		expect(q[__type].schema.schema.fullName.name).toBe("string");
	});
});
