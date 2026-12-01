/**
 * A store's query over a model table shows its waiting writes as model
 * instances, bound to the store's ORM, as its fetched rows are.
 */
import { describe, expect, test } from "bun:test";
import { RecordId } from "surrealdb";
import {
	createStore,
	type HydrationInput,
	orm,
	type SurrealConnection,
	t,
	table,
} from "../../../src";

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

const profileTable = table("optimistic_profile", { name: t.string() });
class OptimisticProfile extends profileTable.model() {
	static hydrate(record: HydrationInput<typeof profileTable.schema>) {
		return Object.assign(new OptimisticProfile(), record);
	}

	rename(name: string) {
		return this.update().set({ name });
	}
}

const taskTable = table("optimistic_task", {
	name: t.string(),
	serverKey: t.string().default("generated"),
	metadata: t.object({ theme: t.string() }),
	profile: t.record("optimistic_profile"),
});
class OptimisticTask extends taskTable.model() {
	#prefix = "Task: ";
	readonly upperName = () => this.name.toUpperCase();

	static hydrate(record: HydrationInput<typeof taskTable.schema>) {
		return Object.assign(new OptimisticTask(), record);
	}

	get label() {
		return `${this.#prefix}${this.name}`;
	}

	rename(name: string) {
		return this.update().set({ name });
	}
}

const rawProfile = {
	id: new RecordId("optimistic_profile", "p1"),
	name: "Countess",
};
const rawTask = {
	id: new RecordId("optimistic_task", "ada"),
	name: "Ada",
	serverKey: "stored",
	metadata: { theme: "dark" },
	profile: new RecordId("optimistic_profile", "p1"),
};

/**
 * An ORM whose selects answer Ada's task, and whose writes fail as a dropped
 * connection does, so that they wait in the store's outbox.
 */
function modelDb() {
	const session = {
		query: async (text: string) => {
			if (!text.startsWith("(SELECT")) throw new Error("socket closed");
			return [
				[
					text.includes("FETCH profile")
						? { ...rawTask, profile: rawProfile }
						: rawTask,
				],
			];
		},
	};
	const db = orm(
		session as unknown as SurrealConnection,
		taskTable.attach(OptimisticTask),
		profileTable.attach(OptimisticProfile),
	);
	Object.defineProperty(db, "live", {
		value: () => ({ subscribe: async () => () => {} }),
	});
	return db;
}

describe("Store model overlays", () => {
	test("hydrates waiting creates and updates as fresh bound instances", async () => {
		const db = modelDb();
		const store = createStore(db, {
			idleMs: 0,
			retry: { minMs: 60_000, maxMs: 60_000 },
		});
		const query = store.query("optimistic_task", (q) => q);
		const fetchedQuery = store.query("optimistic_task", (q) =>
			q.fetch("profile"),
		);
		const unsubscribe = query.subscribe(() => {});
		const unsubscribeFetched = fetchedQuery.subscribe(() => {});
		await tick();
		const rows = () => {
			const snapshot = query.getSnapshot();
			if (snapshot.status !== "success") {
				throw new Error(`store status is ${snapshot.status}`);
			}
			return snapshot.data;
		};
		const fetchedRows = () => {
			const snapshot = fetchedQuery.getSnapshot();
			if (snapshot.status !== "success") {
				throw new Error(`fetched store status is ${snapshot.status}`);
			}
			return snapshot.data;
		};

		const original = rows()[0]!;
		expect(original).toBeInstanceOf(OptimisticTask);
		const fetchedOriginal = fetchedRows()[0]!;
		const nestedProfile = fetchedOriginal.profile;
		expect(nestedProfile).toBeInstanceOf(OptimisticProfile);
		expect(nestedProfile.$orm).toBe(db);

		const created = store.table("optimistic_task").create(
			{
				name: "Bea",
				metadata: { theme: "dark" },
				profile: new RecordId("optimistic_profile", "p1"),
			},
			{ id: "bea" },
		);
		void created.committed.catch(() => {});
		await tick();
		const bea = rows().find((row) => String(row.id) === "optimistic_task:bea");
		expect(bea).toBeInstanceOf(OptimisticTask);
		expect(bea?.id).toEqual(new RecordId("optimistic_task", "bea"));
		expect(bea?.serverKey).toBeUndefined();
		expect(bea?.label).toBe("Task: Bea");
		expect(bea?.upperName()).toBe("BEA");
		expect(bea?.$orm).toBe(db);

		const updated = store
			.table("optimistic_task")
			.update("ada", { name: "Augusta" });
		void updated.committed.catch(() => {});
		await tick();
		const changed = rows().find(
			(row) => String(row.id) === String(original.id),
		)!;
		expect(changed).not.toBe(original);
		expect(changed).toBeInstanceOf(OptimisticTask);
		expect(changed.label).toBe("Task: Augusta");
		expect(changed.upperName()).toBe("AUGUSTA");
		expect(changed.$orm).toBe(db);
		expect(changed.metadata).toBe(original.metadata);
		expect(changed.rename("Augusta Byron")).toBeDefined();
		expect(original.name).toBe("Ada");

		const fetchedChanged = fetchedRows()[0]!;
		expect(fetchedChanged).not.toBe(fetchedOriginal);
		expect(fetchedChanged.profile).toBe(nestedProfile);
		expect(fetchedChanged.profile.$orm).toBe(db);

		unsubscribe();
		unsubscribeFetched();
		await store.dispose?.();
	});
});
