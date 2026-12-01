const { Layer } = require("effect");
const { table, orm, t } = require("surqlize");
const { Surreal } = require("surrealdb");
const { SurrealClient } = require("surrealdb/promise");
const TestTransport = require("surrealdb/testing");

async function main() {
	// A client over the SDK's scripted transport: the query is built, never sent.
	const surreal = await SurrealClient.connect(
		Layer.provideMerge(Surreal.layer({}), TestTransport.layer()),
	);
	const user = table("user", { name: t.string(), age: t.number() });
	const db = orm(surreal, user);
	const _query = db.select("user").where((f) => f.age.gte(18));
	await surreal.close();
	console.log("node-cjs: ok");
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
