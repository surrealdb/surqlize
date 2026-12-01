import type { Orm } from "../schema/orm.ts";
import { type AbstractType, ObjectType } from "../types";
import { defaultFetchOf, resolveFetchObject } from "./select.ts";
import { escapeIdiomPath } from "./utils.ts";

/**
 * The paths a write on `tb` fetches in its result: the table's own, when the
 * write returns its records. `RETURN NONE`, `RETURN DIFF` and a projection give
 * no records to fetch. `RETURN BEFORE` gives the stored records of an UPDATE or
 * UPSERT, but nothing for a write that makes its records, which keeps its NONE.
 */
export function writeFetchPaths(
	orm: Orm,
	tb: string | readonly string[],
	ret: unknown,
	before: boolean,
): string[] {
	if (ret !== undefined && ret !== "after" && !(before && ret === "before")) {
		return [];
	}
	return defaultFetchOf(orm, tb);
}

/** A write's row type with `paths` fetched. */
export function fetchedWriteRow(
	orm: Orm,
	row: AbstractType,
	paths: readonly string[],
): AbstractType {
	if (paths.length === 0 || !(row instanceof ObjectType)) return row;
	return resolveFetchObject(row, paths, orm);
}

/**
 * A write's statement, wrapped to return its records with `paths` fetched.
 * SurrealDB has no `FETCH` on a write, but selects from one with it:
 * `SELECT * FROM (CREATE …) FETCH author`, and `SELECT * FROM ONLY (CREATE ONLY
 * …)` for a single record.
 */
export function displayFetchedWrite(
	query: string,
	only: boolean,
	paths: readonly string[],
): string {
	if (paths.length === 0) return `(${query})`;
	const fetch = paths.map(escapeIdiomPath).join(", ");
	return `(SELECT * FROM ${only ? "ONLY " : ""}(${query}) FETCH ${fetch})`;
}
