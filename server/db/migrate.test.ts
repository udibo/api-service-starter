import { randomBytes } from "node:crypto";

import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";

import { runMigrate } from "./migrate.ts";

describe("pnpm db:migrate", () => {
  it("creates the reports table in the schema DATABASE_URL names, and is safe to run again", async () => {
    const base = inject("templateDatabaseUrl");
    const schema = `migrate_${randomBytes(4).toString("hex")}`;
    const admin = new Client({ connectionString: base });
    await admin.connect();
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const url = new URL(base);
      url.searchParams.set("options", `-c search_path=${schema}`);
      for (let run = 0; run < 2; run++) {
        const printed: string[] = [];
        const code = await runMigrate(
          { DATABASE_URL: url.toString() },
          { out: (text) => printed.push(text), err: (text) => printed.push(text) },
        );
        expect({ code, printed }).toEqual({ code: 0, printed: ["Migrations applied.\n"] });
      }
      const { rows } = await admin.query<{ table_name: string }>(
        "select table_name from information_schema.tables where table_schema = $1 order by table_name",
        [schema],
      );
      expect(rows.map((row) => row.table_name)).toEqual(["__drizzle_migrations", "reports"]);
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });

  it("names a missing DATABASE_URL and exits nonzero", async () => {
    const errors: string[] = [];
    expect(await runMigrate({}, { out: () => undefined, err: (text) => errors.push(text) })).toBe(
      1,
    );
    expect(errors).toEqual(["Cannot start: missing DATABASE_URL. See README.md.\n"]);
  });
});
