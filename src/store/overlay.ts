import { RecordId } from "surrealdb";
import { copyModelContext } from "../schema/model";
import type { OutboxOp } from "./outbox";

/**
 * How a store builds a waiting write's row when its query's rows are model
 * instances: `create` builds a created row, `update` an updated one (or
 * `undefined` to merge the data over it as for a plain row).
 */
export type OverlayMaterializer<T> = {
	create(row: Record<string, unknown>, op: OutboxOp): T;
	update?(row: T, data: Record<string, unknown>, op: OutboxOp): T | undefined;
};

/**
 * Show `ops`, the writes that are waiting to be sent, on top of `rows`.
 *
 * - A create adds a row, if `insert` allows it: always, never, or when the new
 *   row passes the check it is given.
 * - An update changes the row if it is there, and removes it if the changed row
 *   no longer `stays`. A record that is not in the result is not added, as it
 *   may not belong to it.
 * - A delete removes the row.
 *
 * Rows keep their order, and created rows go at the end. The result is a new
 * array; rows that no write touches are the same objects.
 *
 * A row that `keyOf` gives no key for, such as a projection that leaves out
 * `id`, is not the record of any write. It stays where it is, and it is never
 * taken for another row.
 */
export function applyOverlay<T>(
	rows: T[],
	ops: readonly OutboxOp[],
	keyOf: (row: T) => string | undefined,
	insert: boolean | ((row: T) => boolean),
	stays: (row: T) => boolean = () => true,
): T[] {
	return applyOverlayWithMaterializer(rows, ops, keyOf, insert, stays);
}

/**
 * {@link applyOverlay}, with the rows of waiting writes built by
 * `materializer`: a store's query whose rows are model instances shows its
 * waiting writes as instances too, bound to the store's ORM.
 */
export function applyOverlayWithMaterializer<T>(
	rows: T[],
	ops: readonly OutboxOp[],
	keyOf: (row: T) => string | undefined,
	insert: boolean | ((row: T) => boolean),
	stays: (row: T) => boolean = () => true,
	materializer?: OverlayMaterializer<T>,
): T[] {
	if (ops.length === 0) return rows;
	const map = new Map<string | symbol, T>();
	for (const row of rows) map.set(keyOf(row) ?? Symbol(), row);
	for (const op of ops) applyOp(map, op, insert, stays, materializer);
	return [...map.values()];
}

function applyOp<T>(
	map: Map<string | symbol, T>,
	op: OutboxOp,
	insert: boolean | ((row: T) => boolean),
	stays: (row: T) => boolean,
	materializer?: OverlayMaterializer<T>,
): void {
	const id = new RecordId(op.table, op.id as never);
	const key = String(id);
	if (op.kind === "delete") {
		map.delete(key);
	} else if (op.kind === "create") {
		applyCreate(map, key, op, id, insert, materializer);
	} else {
		const existing = map.get(key);
		if (existing === undefined) return;
		const data = op.data ?? {};
		const changed =
			materializer?.update?.(existing, data, op) ?? patch(existing, data);
		if (stays(changed)) map.set(key, changed);
		else map.delete(key);
	}
}

/** Add the row of a waiting create, if `insert` allows it. */
function applyCreate<T>(
	map: Map<string | symbol, T>,
	key: string,
	op: OutboxOp,
	id: RecordId,
	insert: boolean | ((row: T) => boolean),
	materializer: OverlayMaterializer<T> | undefined,
): void {
	if (insert === false) return;
	const data = { ...op.data, id };
	if (typeof insert === "function" && !insert(data as T)) return;
	map.set(key, materializer ? materializer.create(data, op) : (data as T));
}

/** A copy of `row` with `data` merged over it, keeping what kind of object it is. */
function patch<T>(row: T, data: Record<string, unknown>): T {
	const copy = Object.assign(
		Object.create(Object.getPrototypeOf(row)),
		row,
		data,
	) as T;
	// A model instance's copy queries through the same ORM.
	if (typeof row === "object" && row !== null) {
		copyModelContext(row, copy as object);
	}
	return copy;
}
