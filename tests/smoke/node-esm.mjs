import { Layer } from "effect";
import { orm, t, table } from "surqlize";
import { orm as effectOrm } from "surqlize/effect";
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
// The Effect entry shares the builders: a schema of `surqlize` is its own.
const edb = effectOrm({ user });
const _effect = edb.execute(edb.select("user").where((f) => f.age.gte(18)));
await surreal.close();
console.log("node-esm: ok");
