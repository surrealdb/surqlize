# Composing surqlize with surrealkit

`surqlize/surrealkit` puts surqlize's query builder on a schema that SurrealKit owns, and runs effect-surrealkit's statements and surqlize's queries in one transaction. This note records which of the two holds the schema, and why.

## The decision: SurrealKit's schema, read by surqlize

The schema is written once, in SurrealKit's `.surql` files. SurrealKit applies them to a database and reads back what the database holds as a schema document; effect-surrealkit emits from that document a module of table descriptors. surqlize builds its tables from those descriptors with `fromTable(descriptor)` or `fromStore(store)`, and no field is written again on its side.

The reasons, as the code of both shows them:

- **The document is read back from the database.** A descriptor describes what the database holds after the `.surql` was applied, not what a TypeScript declaration hopes it holds. surqlize's `table()` is a declaration that its migrator converges the database to; with SurrealKit applying the schema, a second declaration could only drift from it.
- **The descriptor says more than a surqlize table can.** It carries a schema per operation (`select`, `create`, `merge`, `content`) from the field-presence matrix, field permissions and the row a restricted session reads, every index with its columns, a relation's endpoints, views and functions. Going the other way, SurrealKit reading surqlize's tables, would lose what surqlize does not model and would still need the database to confirm the rest.
- **The descriptors are Effect Schemas, and so are surqlize's types since alpha.2.** Each surqlize field built from a descriptor decodes and checks by the generated schema itself: a string keeps its length check, an integer its range, a literal union its members, a record id its table and its brand. Both libraries decode the same value to the same type.
- **One migration tool.** SurrealKit's migrations and surqlize's migrator would each want to own `DEFINE TABLE` and `DEFINE FIELD`. Tables from a module are queried with surqlize, never migrated by it: do not pass them to `migrate()`, `defineSchema()` or `generateSchema()`.

## What the mapping gives

| Generated | surqlize |
| --- | --- |
| `RecordIdFor("t")`, branded | `record<t>`, holding the brand: links resolve for `withFetch()`, `.out()` and `.in()` |
| a union of record ids | `record<a \| b>` |
| `Struct` | `object` of its fields |
| `Array` | `array` |
| `optionalKey`, `T \| undefined` | `option` |
| `NullOr(T)` | `null \| T` |
| `String`, a literal union of strings | `string`, holding the literals |
| `Int`, `Float`, `SurrealNumber` | `int`, `float`, `number` |
| `Duration`, `Uuid`, `Decimal`, `Bytes`, `Int64` | the surqlize type of the same SDK class |
| `DateTime` | `any`, holding the SDK's `DateTime`: surqlize's `date` holds a `Date` |
| a relation table | an edge from its `in` tables to its `out` tables |

A field the database fills in on create (`DEFAULT`) may be left out of `.content()`; a field no write may set (`VALUE`, `COMPUTED`) is read-only, as a computed field is. `.withFetch()`, `.computed()` and `.attach()` work on a table from a module as on one from `table()`. A computed field that belongs to the schema is better written in the `.surql`, where SurrealKit applies it and the module reads it back.

## One transaction

Both libraries run on the SDK's `Surreal` service: `layer(surrealLayer)` adds effect-surrealkit's `SurrealClient` to the layer that provides it. A statement of effect-surrealkit is a statement of the SDK's protocol, version 1, so the SDK's `execute` runs it on any `Queryable`, a transaction's handle included. surqlize's `db.transaction(body)` gives its body that handle: `db.execute(query, tx)` and `tx.execute(statement, input)` run on the same transaction, which commits when the body succeeds and is cancelled when either fails. The Promise API does the same with `tx.surreal.execute(statement, [input])`.

The transaction is surqlize's, not effect-surrealkit's: `withTransaction` of effect-surrealkit keeps its handle to itself, so a surqlize query cannot join it.

## On the embedded engine

From the SDK's 3.0.0-alpha.4, the embedded engine decodes into the classes `surrealdb` exports, so its values are of the classes the generated schemas check, and the tests run on the engine as on SurrealDB 3.3.4. Keep one copy of `surrealdb` installed (the `overrides`): with two, a generated schema checks against one copy's classes while the client decodes into the other's.
