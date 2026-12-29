import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Sparse MCP server and skill switches applied when a scheduled task launches a new thread. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN tool_overrides_json TEXT`;
});
