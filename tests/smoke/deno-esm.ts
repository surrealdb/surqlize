import { Layer } from "effect";
import { orm, t, table } from "surqlize";
import { Surreal } from "surrealdb";
import { SurrealClient } from "surrealdb/promise";
import * as TestTransport from "surrealdb/testing";

// A client over the SDK's scripted transport: the query is built, never sent.
const surreal = await SurrealClient.connect(
	Layer.provideMerge(Surreal.layer({}), TestTransport.layer()),
);
const user = table("user", { name: t.string(), age: t.number() });
const db = orm(surreal, user);
const _query = db.select("user").where((f) => f.age.gte(18));
await surreal.close();
console.log("deno-esm: ok");
