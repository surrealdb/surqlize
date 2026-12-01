import { describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { type CallFailure, type Connection, Surreal } from "surrealdb";
import { type SurrealConnection, t, table } from "../../../src";
import {
	type AppliedMigration,
	type CurrentSchema,
	checksum,
	IrreversibleMigrationError,
	type MigrateFailure,
	MigrationModifiedError,
	type MigrationPlan,
	Migrator,
	type MigratorOrmError,
	type RollbackFailure,
	rollback,
} from "../../../src/migrate";

/**
 * The migrator's Effects, over the SDK's `Surreal` service.
 *
 * The service here is a stub whose `query` answers as `Effect`s and records
 * what it was asked, so these need no server. The integration suite runs the
 * same Effects on a real connection.
 */

/** Invariant type equality: drift in either direction fails. */
type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false;
type Expect<T extends true> = T;

const user = table("user", { name: t.string() });

/** One recorded migration, with a valid checksum unless told otherwise. */
function migration(
	overrides: Partial<AppliedMigration> = {},
): AppliedMigration {
	const up = overrides.up ?? ["DEFINE TABLE a TYPE NORMAL SCHEMAFULL;"];
	return {
		id: "_migrations:one",
		appliedAt: "2026-01-01T00:00:00.000Z",
		up,
		down: ["REMOVE TABLE a;"],
		checksum: checksum(up),
		...overrides,
	};
}

/** A `Surreal` service that records its queries and replies from a script. */
function service(replies: Record<string, unknown> = {}) {
	const sent: string[] = [];
	const answer = (text: string, bindings?: Record<string, unknown>) => {
		sent.push(text);
		for (const [match, reply] of Object.entries(replies)) {
			if (text.includes(match)) return reply as unknown[];
		}
		if (text.startsWith("CREATE")) {
			return [[{ id: "_migrations:new", ...(bindings?.migration as object) }]];
		}
		return [{}];
	};
	const surreal = {
		query: (text: string, options?: { bindings?: Record<string, unknown> }) =>
			Effect.sync(() => answer(text, options?.bindings)),
	} as unknown as Connection;
	return { layer: Layer.succeed(Surreal, surreal), sent };
}

/** A promise-API connection over the same script, for the facade. */
function connection(replies: Record<string, unknown>) {
	return {
		query: async (text: string) => {
			for (const [match, reply] of Object.entries(replies)) {
				if (text.includes(match)) return reply;
			}
			return [{}];
		},
	} as unknown as SurrealConnection;
}

describe("Migrator, over the Surreal service", () => {
	test("plan reads the schema through the service and changes nothing", async () => {
		const { layer, sent } = service();
		const pending = await Effect.runPromise(
			Migrator.plan([user]).pipe(Effect.provide(layer)),
		);

		expect(pending.hasChanges).toBe(true);
		expect(sent[0]).toBe("INFO FOR DB;");
		expect(sent.some((s) => s.startsWith("DEFINE TABLE user"))).toBe(false);
	});

	test("migrate applies the plan in one query and records it", async () => {
		const { layer, sent } = service();
		const recorded = await Effect.runPromise(
			Migrator.migrate([user]).pipe(Effect.provide(layer)),
		);

		expect(recorded?.id).toBe("_migrations:new");
		expect(recorded?.checksum).toBe(checksum(recorded?.up ?? []));
		expect(sent.filter((s) => s.startsWith("DEFINE TABLE user"))).toHaveLength(
			1,
		);
		expect(sent.at(-1)).toStartWith("CREATE _migrations");
	});

	test("rollback fails with MigrationModifiedError, a tagged error", async () => {
		const tampered = { ...migration(), up: ["DEFINE TABLE b;"] };
		const { layer, sent } = service({ "SELECT * FROM": [[tampered]] });

		const caught = await Effect.runPromise(
			Migrator.rollback().pipe(
				Effect.map(() => "rolled back"),
				Effect.catchTag("MigrationModifiedError", (error) =>
					Effect.succeed(error.actual),
				),
				Effect.provide(layer),
			),
		);

		expect(caught).toBe(checksum(["DEFINE TABLE b;"]));
		expect(
			sent.some((s) => s.startsWith("REMOVE") || s.startsWith("DELETE")),
		).toBe(false);
	});

	test("rollback fails with IrreversibleMigrationError for a hidden key", async () => {
		const hidden = migration({
			down: [
				"DEFINE ACCESS jw ON DATABASE TYPE JWT ALGORITHM HS512 KEY '[REDACTED]';",
			],
		});
		const { layer } = service({ "SELECT * FROM": [[hidden]] });

		const error = await Effect.runPromise(
			Migrator.rollback().pipe(Effect.flip, Effect.provide(layer)),
		);

		expect(error).toBeInstanceOf(IrreversibleMigrationError);
		expect(error._tag).toBe("IrreversibleMigrationError");
	});

	test("a row that is not a migration fails as an OrmError", async () => {
		const { layer } = service({ "SELECT * FROM": [[{ id: 1 }]] });

		const error = await Effect.runPromise(
			Migrator.applied().pipe(Effect.flip, Effect.provide(layer)),
		);

		expect(error._tag).toBe("OrmError");
		expect(error.message).toContain("is not a recorded migration");
	});

	test("the Promise rollback rejects with the same tagged error", async () => {
		const tampered = { ...migration(), up: ["DEFINE TABLE b;"] };

		const error = await rollback(
			connection({ "SELECT * FROM": [[tampered]] }),
		).catch((error: unknown) => error);

		expect(error).toBeInstanceOf(MigrationModifiedError);
		expect((error as Error).message).toContain("has been modified");
	});
});

/** Each Effect needs the `Surreal` service, and names exactly what it fails with. */
const planned = Migrator.plan([user]);
export type _PlanA = Expect<
	Equal<Effect.Success<typeof planned>, MigrationPlan>
>;
export type _PlanE = Expect<
	Equal<Effect.Error<typeof planned>, CallFailure | MigratorOrmError>
>;
export type _PlanR = Expect<Equal<Effect.Services<typeof planned>, Surreal>>;

const migrated = Migrator.migrate([user]);
export type _MigrateA = Expect<
	Equal<Effect.Success<typeof migrated>, AppliedMigration | null>
>;
export type _MigrateE = Expect<
	Equal<Effect.Error<typeof migrated>, MigrateFailure>
>;

const undone = Migrator.rollback();
export type _RollbackE = Expect<
	Equal<
		Effect.Error<typeof undone>,
		| CallFailure
		| MigratorOrmError
		| MigrationModifiedError
		| IrreversibleMigrationError
	>
>;
export type _RollbackFailure = Expect<
	Equal<Effect.Error<typeof undone>, RollbackFailure>
>;

const read = Migrator.introspect();
export type _IntrospectA = Expect<
	Equal<Effect.Success<typeof read>, CurrentSchema>
>;
export type _IntrospectR = Expect<Equal<Effect.Services<typeof read>, Surreal>>;
