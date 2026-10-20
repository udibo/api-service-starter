import { fileURLToPath } from "node:url";

import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";

import { PROCESS_OUTPUT } from "../commands/io.ts";
import type { CommandOutput } from "../commands/io.ts";
import { ConfigError, readDatabaseUrl } from "../config.ts";
import type { Env } from "../config.ts";
import { connect } from "./client.ts";
import type { Database } from "./client.ts";

/** The committed migrations, generated from `schema.ts` by `pnpm db:generate`. */
export const MIGRATIONS_FOLDER: string = fileURLToPath(new URL("./migrations", import.meta.url));

/**
 * Applies the committed migrations that `db` has not applied yet. The ledger
 * table lives in the connection's own schema beside the tables, so a
 * `DATABASE_URL` that sets `search_path` keeps one schema's history to itself.
 */
export async function migrateDatabase(db: Database): Promise<void> {
  const { rows } = await db.execute<{ schema: string }>(sql`select current_schema() as schema`);
  const schema = rows[0]?.schema;
  if (!schema) throw new Error("The database connection has no current schema.");
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER, migrationsSchema: schema });
}

/** `pnpm db:migrate`: applies the migrations to `DATABASE_URL` and returns the exit code. */
export async function runMigrate(
  env: Env,
  output: CommandOutput = PROCESS_OUTPUT,
): Promise<number> {
  let url: string;
  try {
    url = readDatabaseUrl(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    output.err(`${error.message}\n`);
    return 1;
  }
  const db = connect(url);
  try {
    await migrateDatabase(db);
    output.out("Migrations applied.\n");
    return 0;
  } finally {
    await db.$client.end();
  }
}

if (import.meta.main) {
  process.exitCode = await runMigrate(process.env);
}
