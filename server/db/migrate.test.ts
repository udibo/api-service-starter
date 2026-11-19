import { randomBytes } from "node:crypto";

import { getTableConfig } from "drizzle-orm/pg-core";
import { Client, Pool } from "pg";
import { describe, expect, inject, it, vi } from "vitest";

import { runMigrate } from "./migrate.ts";
import { reports } from "./schema.ts";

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

  it("retains the organization/date index and time zone when generating a migration", () => {
    expect(reports.createdAt.getSQLType()).toBe("timestamp with time zone");
    expect(
      getTableConfig(reports).indexes.map(({ config }) =>
        config.columns.map((column) => ("name" in column ? column.name : undefined)),
      ),
    ).toContainEqual(["organization_id", "created_at"]);
  });

  it("names a missing search path and releases the command's pool on failure", async () => {
    const url = new URL(inject("templateDatabaseUrl"));
    url.searchParams.set("options", `-c search_path=absent_${randomBytes(5).toString("hex")}`);
    using end = vi.spyOn(Pool.prototype, "end");
    await expect(runMigrate({ DATABASE_URL: url.toString() })).rejects.toThrow(
      "The database connection has no current schema.",
    );
    expect(end).toHaveBeenCalledOnce();
  });

  it("names a missing DATABASE_URL and exits nonzero", async () => {
    const errors: string[] = [];
    expect(await runMigrate({}, { out: () => undefined, err: (text) => errors.push(text) })).toBe(
      1,
    );
    expect(errors).toEqual(["Cannot start: missing DATABASE_URL. See README.md.\n"]);
  });
});
