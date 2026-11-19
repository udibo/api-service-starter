import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { expect, inject, it } from "vitest";

import { reportStore } from "./reports.ts";

it("explains an insert that a database trigger skipped", async () => {
  const pool = new Pool({ connectionString: inject("templateDatabaseUrl"), max: 1 });
  try {
    await pool.query("create temporary table reports (like reports including all)");
    await pool.query(
      "create function pg_temp.skip_report() returns trigger language plpgsql as $$ begin return null; end $$",
    );
    await pool.query(
      "create trigger skip before insert on pg_temp.reports for each row execute function pg_temp.skip_report()",
    );
    const store = reportStore(drizzle({ client: pool }));
    await expect(store.add("org", "writer", { title: "Sample", body: "" })).rejects.toThrow(
      "Postgres returned no row for the inserted report.",
    );
  } finally {
    await pool.end();
  }
});
