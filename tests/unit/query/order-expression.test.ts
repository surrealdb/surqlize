import { describe, expect, test } from "bun:test";
import type { SurrealConnection } from "../../../src";
import { __display, displayContext, orm, t, table, vector } from "../../../src";
import { OrmError } from "../../../src/error";

function render(query: unknown) {
	const ctx = displayContext();
	const sql = (
		query as { [__display]: (ctx: ReturnType<typeof displayContext>) => string }
	)[__display](ctx);
	return { sql, values: Object.values(ctx.variables) };
}

describe("ORDER BY an expression", () => {
	const doc = table("doc", {
		title: t.string(),
		age: t.number(),
		name: t.object({ first: t.string(), last: t.string() }),
		embedding: t.array(t.number()),
	});

	const db = orm({} as SurrealConnection, doc);

	test("a function call is hoisted into the projection under an alias and removed by OMIT", () => {
		const { sql } = render(
			db.select("doc").orderBy((d) => vector.magnitude(d.embedding), "DESC"),
		);

		expect(sql).toContain(
			"SELECT *, vector::magnitude($this.embedding) AS __order_0 OMIT __order_0 FROM",
		);
		expect(sql).toContain("ORDER BY __order_0 DESC");
	});

	test("the expression is not placed directly after ORDER BY (SurrealQL rejects it there)", () => {
		const { sql } = render(
			db.select("doc").orderBy((d) => vector.magnitude(d.embedding)),
		);
		expect(sql).not.toContain("ORDER BY vector::");
	});

	test("field-path callbacks still render as plain idioms and are not hoisted", () => {
		const { sql } = render(db.select("doc").orderBy((d) => d.name.last, "ASC"));

		expect(sql).toContain("ORDER BY name.last ASC");
		expect(sql).not.toContain("$this");
		expect(sql).not.toContain("__order_");
		expect(sql).toContain("SELECT * FROM");
	});

	test("string field names still render as plain idioms", () => {
		const { sql } = render(db.select("doc").orderBy("age", "ASC"));
		expect(sql).toContain("ORDER BY age ASC");
		expect(sql).not.toContain("__order_");
	});

	test("expressions mix with field keys, keeping call order", () => {
		const { sql } = render(
			db
				.select("doc")
				.orderBy("title", "ASC")
				.orderBy((d) => vector.magnitude(d.embedding), "DESC")
				.orderBy("age", "DESC"),
		);

		expect(sql).toContain("ORDER BY title ASC, __order_0 DESC, age DESC");
		expect(sql).toContain("AS __order_0 OMIT __order_0");
	});

	test("each expression gets its own alias", () => {
		const { sql } = render(
			db
				.select("doc")
				.orderBy((d) => vector.magnitude(d.embedding), "ASC")
				.orderBy((d) => vector.magnitude(d.embedding), "DESC"),
		);

		expect(sql).toContain("AS __order_0");
		expect(sql).toContain("AS __order_1");
		expect(sql).toContain("ORDER BY __order_0 ASC, __order_1 DESC");
	});

	test("an expression sort beside a returned object is selected under its alias and omitted", () => {
		const { sql } = render(
			db
				.select("doc")
				.orderBy((d) => vector.magnitude(d.embedding), "DESC")
				.return((d) => ({ title: d.title })),
		);

		expect(sql).toBe(
			"(SELECT $this.title AS title, vector::magnitude($this.embedding) AS __order_0 OMIT __order_0 FROM $_v0 ORDER BY __order_0 DESC)",
		);
	});

	test("an expression sort combined with a return() of a single value is rejected rather than leaking its alias", () => {
		const query = db
			.select("doc")
			.orderBy((d) => vector.magnitude(d.embedding), "DESC")
			.return((d) => d.title);

		expect(() => render(query)).toThrow(OrmError);
		expect(() => render(query)).toThrow(/a return\(\) of a single value/);
	});

	test("an expression sort combined with groupBy() is rejected: a grouped sort key must be a selected field", () => {
		const query = db
			.select("doc")
			.groupBy("title")
			.orderBy((d) => vector.magnitude(d.embedding), "DESC")
			.return((d) => ({ title: d.title }));

		expect(() => render(query)).toThrow(
			/cannot be combined with groupBy\(\) or groupAll\(\)/,
		);
	});

	test("an expression sort combined with groupAll() is rejected the same way", () => {
		const query = db
			.select("doc")
			.groupAll()
			.orderBy((d) => vector.magnitude(d.embedding));

		expect(() => render(query)).toThrow(
			/cannot be combined with groupBy\(\) or groupAll\(\)/,
		);
	});

	test("an expression sort with split() is hoisted, and renders bare beside the split row", () => {
		const { sql } = render(
			db
				.select("doc")
				.split("embedding")
				.orderBy((d) => vector.magnitude(d.embedding), "DESC"),
		);

		expect(sql).toContain(
			"SELECT *, vector::magnitude(embedding) AS __order_0 OMIT __order_0 FROM $_v0 SPLIT embedding ORDER BY __order_0 DESC",
		);
	});

	test("orderByNumeric and orderByCollate accept expressions too", () => {
		const { sql } = render(
			db
				.select("doc")
				.orderByNumeric((d) => vector.magnitude(d.embedding), "DESC"),
		);
		expect(sql).toContain("ORDER BY __order_0 NUMERIC DESC");
	});
});

// SurrealDB 3.0.x refuses ORDER BY on an object `SELECT VALUE { … }`, and on a
// field list that does not select the sort key ("Missing order idiom"), as 3.1
// and 3.2 do too. A query returning an object is a field list, and each of its
// sort keys is selected under its own alias and omitted again.
describe("ORDER BY beside a returned object", () => {
	const doc = table("doc", {
		title: t.string(),
		age: t.number(),
		name: t.object({ first: t.string(), last: t.string() }),
		tags: t.array(t.string()),
	});

	const db = orm({} as SurrealConnection, doc);

	test("a field name sorts by the stored field, under an alias", () => {
		const { sql } = render(
			db
				.select("doc")
				.where((d) => d.age.gt(1))
				.orderBy("age")
				.return((d) => ({ title: d.title, age: d.age })),
		);

		expect(sql).toBe(
			"(SELECT $this.title AS title, $this.age AS age, $this.age AS __order_0 OMIT __order_0 FROM $_v0 WHERE $this.age > $_v1 ORDER BY __order_0)",
		);
		expect(sql).not.toContain("VALUE");
	});

	test("a field the object does not select sorts all the same", () => {
		const { sql } = render(
			db
				.select("doc")
				.orderBy((d) => d.name.last, "DESC")
				.orderByNumeric("age")
				.orderByCollate("title", "ASC")
				.return((d) => ({ first: d.name.first }))
				.limit(2),
		);

		expect(sql).toBe(
			"(SELECT $this.name.first AS first, $this.name.last AS __order_0, $this.age AS __order_1, $this.title AS __order_2 OMIT __order_0, __order_1, __order_2 FROM $_v0 ORDER BY __order_0 DESC, __order_1 NUMERIC, __order_2 COLLATE ASC LIMIT $_v1)",
		);
	});

	test("an object sort spec sorts under aliases too", () => {
		const { sql } = render(
			db
				.select("doc")
				.orderBy({ name: { last: "asc" }, age: "desc" })
				.return((d) => ({ title: d.title })),
		);

		expect(sql).toContain(
			"$this.name.last AS __order_0, $this.age AS __order_1 OMIT __order_0, __order_1",
		);
		expect(sql).toContain("ORDER BY __order_0 ASC, __order_1 DESC");
	});

	test("a split row names its sort key bare", () => {
		const { sql } = render(
			db
				.select("doc")
				.split("tags")
				.orderBy("age", "DESC")
				.return((d) => ({ tags: d.tags, title: d.title })),
		);

		expect(sql).toBe(
			"(SELECT tags AS tags, title AS title, age AS __order_0 OMIT __order_0 FROM $_v0 SPLIT tags ORDER BY __order_0 DESC)",
		);
	});

	test("an object that is not sorted stays a VALUE projection", () => {
		const { sql } = render(
			db.select("doc").return((d) => ({ title: d.title })),
		);
		expect(sql).toBe("(SELECT VALUE { title: $this.title } FROM $_v0)");
	});

	test("a single returned value and a grouped query sort as before", () => {
		expect(
			render(
				db
					.select("doc")
					.orderBy("age")
					.return((d) => d.title),
			).sql,
		).toBe("(SELECT VALUE $this.title FROM $_v0 ORDER BY age)");
		expect(
			render(
				db
					.select("doc")
					.groupBy("title")
					.orderBy("title")
					.return((d) => ({ title: d.title })),
			).sql,
		).toBe("(SELECT title AS title FROM $_v0 GROUP BY title ORDER BY title)");
	});
});
