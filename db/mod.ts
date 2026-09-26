/**
 * The database this app reads and writes, at `DATABASE_URL`. Import `db` from
 * here in app code; tests and scripts that need a different database call
 * {@linkcode connect} instead.
 *
 * @module
 */

import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import { DATABASE_URL } from "@/config.ts";

/** A Drizzle client with its connection pool, which `$client.end()` closes. */
export type Database = NodePgDatabase & { $client: Pool };

/** A Drizzle client on the database at `url`. Close it with `$client.end()`. */
export function connect(url: string): Database {
  return drizzle({ connection: url, casing: "snake_case" });
}

/** This app's database. */
export const db: Database = connect(DATABASE_URL);
