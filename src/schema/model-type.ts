import { Schema, SchemaGetter } from "effect";
import { type AbstractType, ObjectType, structOf } from "../types";
import { guard } from "../types/effect-schema";
import type { ModelClass } from "../utils/model";
import {
	hydrateModelRow,
	MODEL_SCHEMA,
	type ModelSchemaMetadata,
} from "./model";

/**
 * The object type of a table linked to a class: rows parse into instances of
 * the class, and the inferred type is the row fields plus the class instance.
 */
// Internal: reachable by type through `TableSchema.schema`, but not part of the
// package's named exports.
export class ModelType<
	Fd extends Record<string, AbstractType> = Record<string, AbstractType>,
	I = unknown,
> extends ObjectType<Fd> {
	declare infer: ObjectType<Fd>["infer"] & I;
	declare accept: ObjectType<Fd>["accept"] &
		Omit<I, keyof ObjectType<Fd>["infer"]>;
	readonly [MODEL_SCHEMA]: ModelSchemaMetadata;

	constructor(
		fields: Fd,
		readonly model: ModelClass,
		readonly tb: string,
		readonly usesModelBase: boolean,
	) {
		super(fields);
		this[MODEL_SCHEMA] = { tb, model, usesModelBase };
	}

	override get effectSchema(): Schema.Codec<
		ObjectType<Fd>["infer"] & I,
		unknown
	> {
		return super.effectSchema as unknown as Schema.Codec<
			ObjectType<Fd>["infer"] & I,
			unknown
		>;
	}

	/** Decode a row into an instance of the linked class. */
	override parse(value: unknown): this["infer"] {
		return super.parse(value) as this["infer"];
	}

	/**
	 * The row's Struct, decoded and then hydrated into an instance of the
	 * linked class, by its static `hydrate()` when it has one. A written value is checked as a row: it need not be an
	 * instance.
	 */
	override buildSchema(): Schema.Top {
		const row = structOf(this.schema);
		const isRow = Schema.is(row);
		return row.pipe(
			Schema.decodeTo(
				guard(this, (value): value is object => isRow(value)),
				{
					decode: SchemaGetter.transform((value: unknown) =>
						hydrateModelRow(this.model, this.tb, this.usesModelBase, value),
					),
					encode: SchemaGetter.transform((value: object): unknown => value),
				},
			),
		);
	}
}
