import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { orm, t, table } from "surqlize";
import type { Capability } from "surrealdb";
import type { SurrealClient } from "surrealdb/promise";

/**
 * Awaiting a query and handing it to `Effect.promise` must type-check on
 * TypeScript 7 as on TypeScript 5: `Awaited<…>` of a query resolves to its
 * row type, not to a circular instantiation (TS5114). `bun run type-check`
 * and `bun run type-check:ts7` both compile this file.
 */

type Equal<A, B> =
	(<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2
		? true
		: false;
const assertType = <T extends true>() => undefined as unknown as T;

const kernelAccount = table("kernel_account", {
	tenantId: t.string(),
	entityId: t.string(),
	name: t.string(),
	status: t.union([t.literal("active"), t.literal("closed")]),
	revision: t.number(),
	openedAt: t.date(),
	tags: t.array(t.string()),
	owner: t.option(t.record("user")),
});

type Row = {
	entityId: string;
	name: string;
	status: "active" | "closed";
	revision: number;
};

// Never run: only its types matter.
const typesOnly = (client: SurrealClient<Capability.All>) => {
	const query = orm(client, kernelAccount)
		.select("kernel_account")
		.where((a) => a.tenantId.eq("tenant-a"))
		.return((a) => ({
			entityId: a.entityId,
			name: a.name,
			status: a.status,
			revision: a.revision,
		}));

	const viaAwait = async () => await query;
	const viaEffect = Effect.gen(function* () {
		const rows = yield* Effect.promise(() => query);
		assertType<Equal<typeof rows, Row[]>>();
		return rows;
	});

	const one = orm(client, kernelAccount).select("kernel_account", "a");
	const viaEffectOne = Effect.promise(() => one);

	assertType<Equal<Awaited<typeof query>, Row[]>>();
	assertType<Equal<Awaited<ReturnType<typeof viaAwait>>, Row[]>>();
	assertType<Equal<Effect.Success<typeof viaEffect>, Row[]>>();
	assertType<Equal<Effect.Success<typeof viaEffectOne>, Awaited<typeof one>>>();
	return [viaAwait, viaEffect, viaEffectOne];
};

describe("an awaited query", () => {
	test("resolves to its row type, on TypeScript 5 and 7", () => {
		expect(typeof typesOnly).toBe("function");
	});
});
