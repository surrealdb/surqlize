import { describe, expect, test } from "bun:test";
import { edge, expr, orm, t, table } from "surqlize";
import { RecordId } from "surrealdb";
import { testClient } from "../client";

/**
 * A write takes a readonly array, tuple or set at any depth (`as const` data,
 * or a module generated as deeply readonly), while a read still gives mutable
 * ones. `tsc` (run by `bun run type-check`) fails on any mismatch, so these
 * tests are about types, with a runtime check alongside.
 */

type Equal<A, B> =
	(<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2
		? true
		: false;
const assertType = <T extends true>() => undefined as unknown as T;

const client = await testClient();

const post = table("post", {
	title: t.string(),
	tags: t.array(t.string()),
	pair: t.array([t.string(), t.number()]),
	labels: t.set(t.string()),
	meta: t.object({ links: t.array(t.object({ href: t.string() })) }),
	aliases: t.option(t.array(t.string())),
	either: t.union([t.string(), t.array(t.number())]),
}).computed("tagCount", t.number(), expr("array::len($this.tags)"));

const linked = edge("post", "linked", "post", {
	via: t.array(t.string()),
});

const db = orm(client, post, linked);

/** A whole post as a deeply readonly value, as `as const` or a generated module gives it. */
const data = {
	title: "Hello",
	tags: ["a", "b"],
	pair: ["x", 1],
	labels: new Set(["a"]) as ReadonlySet<string>,
	meta: { links: [{ href: "/a" }] },
	aliases: ["hi"],
	either: [1, 2],
} as const;

const readonlyTags: readonly string[] = ["a"];

describe("a write takes readonly values", () => {
	test("accept is infer with each array, tuple and set readonly", () => {
		type Fields = (typeof post)["schema"]["schema"];
		assertType<Equal<Fields["tags"]["accept"], readonly string[]>>();
		assertType<Equal<Fields["pair"]["accept"], readonly [string, number]>>();
		assertType<Equal<Fields["labels"]["accept"], ReadonlySet<string>>>();
		assertType<
			Equal<Fields["meta"]["accept"], { links: readonly { href: string }[] }>
		>();
		assertType<
			Equal<Fields["aliases"]["accept"], readonly string[] | undefined>
		>();
		assertType<Equal<Fields["either"]["accept"], string | readonly number[]>>();
		expect(post.schema.schema.tags.name).toBe("array");
	});

	test("create, insert and relate take it", () => {
		const created = db.create("post").content(data);
		expect(created.toString()).toContain("CONTENT");
		db.create("post").merge({ tags: readonlyTags });
		db.create("post").replace(data);
		db.create("post").set({ tags: readonlyTags });
		db.insert("post", [data]).onDuplicate({ tags: readonlyTags });
		const from = new RecordId("post", "a");
		const to = new RecordId("post", "b");
		db.relate("linked", from, to).content({ via: readonlyTags });
		db.relate("linked", from, to).set({ via: readonlyTags });
		db.relate("linked", from, to).merge({ via: readonlyTags });
	});

	test("update and upsert take it", () => {
		const updated = db.update("post").content(data);
		expect(updated.toString()).toContain("CONTENT");
		db.update("post").merge({ meta: { links: data.meta.links } });
		db.update("post").replace(data);
		db.update("post").set({ tags: { "+=": readonlyTags } });
		db.update("post").set({ "meta.links": data.meta.links });
		db.upsert("post").content(data);
		db.upsert("post").merge({ pair: data.pair });
	});

	test("what a write may not set is still refused", () => {
		// @ts-expect-error `tagCount` is computed: no write sets it
		db.create("post").content({ ...data, tagCount: 2 });
		// @ts-expect-error `id` is the create's argument, not data
		db.create("post").content({ ...data, id: new RecordId("post", "x") });
		// @ts-expect-error a tag is a string, readonly or not
		db.create("post").content({ ...data, tags: [1] as const });
		// @ts-expect-error a link's `href` is a string
		db.update("post").merge({ meta: { links: [{ href: 1 }] as const } });
		// @ts-expect-error `title` is required on create
		db.create("post").content({ ...data, title: undefined });
		expect(true).toBe(true);
	});
});

describe("a read still gives mutable values", () => {
	test("a selected row and a parsed input keep mutable arrays and sets", () => {
		const query = db.select("post");
		type Row = (typeof query)["entry"]["infer"];
		assertType<Equal<Row["tags"], string[]>>();
		assertType<Equal<Row["pair"], [string, number]>>();
		assertType<Equal<Row["labels"], Set<string>>>();
		assertType<Equal<Row["meta"]["links"], { href: string }[]>>();

		const parsed = post.parse({
			title: "t",
			tags: ["a"],
			pair: ["x", 1],
			labels: new Set(["a"]),
			meta: { links: [] },
			either: "s",
		});
		assertType<Equal<typeof parsed.tags, string[]>>();
		parsed.tags.push("b");
		expect(parsed.tags).toEqual(["a", "b"]);
	});
});
