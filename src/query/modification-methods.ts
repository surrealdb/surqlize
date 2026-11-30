import { OrmError } from "../error.ts";
import type { ComputedKeys } from "../schema/table.ts";
import type {
	AbstractType,
	HasDefault,
	ObjectType,
	OptionType,
} from "../types";
import type { DisplayContext } from "../utils/display.ts";
import { renderData } from "./defaults.ts";
import {
	escapeIdiomPath,
	generateSetAssignments,
	processSetOperators,
	type SetValue,
} from "./utils.ts";

// Shared types
/**
 * Every field path of a schema as a dotted string: each top-level field, and
 * each field of a nested object (`name`, `name.first`).
 */
type FieldPath<S, Prefix extends string = ""> = {
	[K in keyof S & string]:
		| `${Prefix}${K}`
		| (ObjectOf<S[K]> extends infer Inner
				? [Inner] extends [never]
					? never
					: FieldPath<Inner, `${Prefix}${K}.`>
				: never);
}[keyof S & string];

/**
 * The fields of an object type, looking through one `option<…>` so that a
 * nested `t.option(t.object(…))` can be set by its dotted paths too. `never` for
 * anything that is not an object.
 */
type ObjectOf<T> =
	T extends ObjectType<infer Inner>
		? Inner
		: T extends OptionType<infer Inner extends AbstractType>
			? Inner extends ObjectType<infer Fields>
				? Fields
				: never
			: never;

/** The type of the field at a dotted `Path` in a schema, or `never` if there is none. */
type PathType<S, Path extends string> = Path extends keyof S
	? S[Path]
	: Path extends `${infer Head}.${infer Rest}`
		? Head extends keyof S
			? ObjectOf<S[Head]> extends infer Inner
				? [Inner] extends [never]
					? never
					: PathType<Inner, Rest>
				: never
			: never
		: never;

/**
 * The dotted paths into nested object fields (`"name.first"`), each taking the
 * value its field takes. Top-level fields are in {@link SetData} itself.
 */
type DottedSetData<S> = {
	[P in Extract<FieldPath<S>, `${string}.${string}`>]?: PathType<
		S,
		P
	> extends infer F extends AbstractType
		? SetValue<F>
		: never;
};

/**
 * The dotted keys of `D` whose parent object is not also a key of `D`. Each maps
 * to `never`, so `D & OrphanDottedKeys<D>` rejects them: a CREATE or RELATE
 * would otherwise store a partial object that cannot be read back in full.
 */
export type OrphanDottedKeys<D> = {
	[K in keyof D as K extends `${infer Root}.${string}`
		? Root extends keyof D
			? never
			: K
		: never]: never;
};

/**
 * Throw if a dotted key in `data` has no parent object set in the same call. The
 * runtime check behind {@link OrphanDottedKeys}, for data that is not typed.
 *
 * @throws {OrmError} Naming the key and the missing parent object.
 */
export function assertDottedRootsSupplied(data: Record<string, unknown>): void {
	for (const key of Object.keys(data)) {
		const dot = key.indexOf(".");
		if (dot === -1) continue;
		const root = key.slice(0, dot);
		if (data[root] !== undefined) continue;
		throw new OrmError(
			`set() key "${key}" writes into "${root}", but "${root}" is not set in the same call. Set the parent object in full alongside it (for example .set({ ${root}: { … }, "${key}": … })): CREATE and RELATE would otherwise store a partial object that cannot be read back.`,
		);
	}
}

/**
 * The fields a write may set: every field except the computed (read-only) ones,
 * and the dotted paths into nested object fields.
 */
export type SetData<T extends ObjectType> = {
	[K in Exclude<keyof T["schema"], ComputedKeys<T["schema"]>>]?: SetValue<
		T["schema"][K]
	>;
} & DottedSetData<T["schema"]>;

/** A field that may be left out on create: it has a default or accepts `NONE`. */
type OptionalOnCreate<F extends AbstractType> = F extends HasDefault
	? true
	: undefined extends F["infer"]
		? true
		: false;

/**
 * Which side of a type: `"infer"`, the value a read gives, or `"accept"`, the
 * value a write takes, where an array or a set may also be readonly.
 */
export type ValueSide = "infer" | "accept";

/**
 * Input for creating a record: every field except `id`. Fields that carry a
 * `.default()` (or are `option<…>`) are optional. `Side` is `"infer"` for the
 * data `parse()` returns, and `"accept"` for what a write takes, so a readonly
 * value (a generated module's create input, say) passes to `.content()`.
 */
export type CreateInput<
	T extends ObjectType,
	Side extends ValueSide = "infer",
> = {
	[K in Exclude<
		keyof T["schema"],
		"id" | ComputedKeys<T["schema"]>
	> as OptionalOnCreate<T["schema"][K]> extends true
		? never
		: K]: T["schema"][K][Side];
} & {
	[K in Exclude<
		keyof T["schema"],
		"id" | ComputedKeys<T["schema"]>
	> as OptionalOnCreate<T["schema"][K]> extends true
		? K
		: never]?: T["schema"][K][Side];
} & {};

/**
 * The record a write may supply: the schema's fields without the computed
 * ones. The members of a linked class (its methods, the model helpers) are
 * not data, so they are left out. `Side` is as for {@link CreateInput}.
 */
export type WriteData<
	E extends AbstractType,
	Side extends ValueSide = "infer",
> =
	E extends ObjectType<infer Fields extends Record<string, AbstractType>>
		? Omit<ObjectType<Fields>[Side], ComputedKeys<Fields>>
		: E[Side];

export type JsonPatchOp =
	| { op: "add"; path: string; value: unknown }
	| { op: "remove"; path: string }
	| { op: "replace"; path: string; value: unknown }
	| { op: "move"; from: string; path: string }
	| { op: "copy"; from: string; path: string }
	| { op: "test"; path: string; value: unknown };

export type ModificationMode =
	| "set"
	| "content"
	| "merge"
	| "patch"
	| "replace";

// Shared state interface
export interface ModificationState {
	_set?: Record<string, unknown>;
	_unset?: string[];
	_content?: unknown;
	_merge?: unknown;
	_patch?: JsonPatchOp[];
	_replace?: unknown;
	_modificationMode?: ModificationMode;
}

/**
 * Assert that a new modification mode is compatible with the current one.
 *
 * @param currentMode - The currently active mode, if any.
 * @param newMode - The mode being requested.
 * @throws {OrmError} If `currentMode` is set and differs from `newMode`.
 */
export function checkModificationMode(
	currentMode: ModificationMode | undefined,
	newMode: ModificationMode,
): void {
	if (currentMode && currentMode !== newMode) {
		throw new OrmError(
			`Cannot use ${newMode}() when ${currentMode}() has already been used`,
		);
	}
}

/**
 * Apply a SET modification to the state.
 *
 * @throws {OrmError} If a conflicting modification mode is already active.
 */
export function applySet(
	state: ModificationState,
	data: Record<string, unknown>,
): void {
	checkModificationMode(state._modificationMode, "set");
	state._modificationMode = "set";
	const processedData = processSetOperators(data);
	state._set = { ...state._set, ...processedData };
}

/**
 * Apply an UNSET modification to the state.
 *
 * @throws {OrmError} If a conflicting modification mode is already active.
 */
export function applyUnset(state: ModificationState, fields: string[]): void {
	checkModificationMode(state._modificationMode, "set");
	state._modificationMode = "set";
	state._unset = [...(state._unset || []), ...fields];
}

/**
 * Apply a CONTENT modification to the state.
 *
 * @throws {OrmError} If a conflicting modification mode is already active.
 */
export function applyContent(state: ModificationState, data: unknown): void {
	checkModificationMode(state._modificationMode, "content");
	state._modificationMode = "content";
	state._content = data;
}

/**
 * Apply a MERGE modification to the state.
 *
 * @throws {OrmError} If a conflicting modification mode is already active.
 */
export function applyMerge(state: ModificationState, data: unknown): void {
	checkModificationMode(state._modificationMode, "merge");
	state._modificationMode = "merge";
	state._merge = data;
}

/**
 * Apply a PATCH modification to the state.
 *
 * @throws {OrmError} If a conflicting modification mode is already active.
 */
export function applyPatch(
	state: ModificationState,
	operations: JsonPatchOp[],
): void {
	checkModificationMode(state._modificationMode, "patch");
	state._modificationMode = "patch";
	state._patch = operations;
}

/**
 * Apply a REPLACE modification to the state.
 *
 * @throws {OrmError} If a conflicting modification mode is already active.
 */
export function applyReplace(state: ModificationState, data: unknown): void {
	checkModificationMode(state._modificationMode, "replace");
	state._modificationMode = "replace";
	state._replace = data;
}

/**
 * Render the SET / UNSET data clause.
 *
 * An UPDATE takes *either* a SET clause or an UNSET clause — `SET a = 1 UNSET b`
 * is a parse error ("Unexpected token `UNSET`"). So when a query uses both, the
 * unsets are folded into the SET clause as `field = NONE`, which is how you
 * clear a field from inside a SET and is what SurrealDB stores for an absent
 * `option<T>` anyway.
 *
 * `.unset()` on its own still emits a real UNSET clause.
 */
function displaySetUnsetClause(
	state: ModificationState,
	ctx: DisplayContext,
): string {
	const unset = state._unset ?? [];
	const assignments = state._set ? generateSetAssignments(state._set, ctx) : [];

	if (assignments.length > 0) {
		// NONE is a literal, not a bound value: a parameter bound to `undefined`
		// is omitted from the payload entirely, which is a different thing.
		for (const path of unset) {
			assignments.push(`${escapeIdiomPath(path)} = NONE`);
		}
		return ` SET ${assignments.join(", ")}`;
	}

	if (unset.length > 0) {
		return ` UNSET ${unset.map(escapeIdiomPath).join(", ")}`;
	}

	return "";
}

// Helper function to generate modification clause SQL
export function displayModificationClause(
	state: ModificationState,
	ctx: DisplayContext,
): string {
	if (state._content) {
		return /* surql */ ` CONTENT ${renderData(state._content, ctx)}`;
	}
	if (state._merge) {
		return /* surql */ ` MERGE ${renderData(state._merge, ctx)}`;
	}
	if (state._patch) {
		return /* surql */ ` PATCH ${ctx.var(state._patch)}`;
	}
	if (state._replace) {
		return /* surql */ ` REPLACE ${ctx.var(state._replace)}`;
	}
	if (state._set || state._unset) {
		return displaySetUnsetClause(state, ctx);
	}

	return "";
}
