/**
 * Sample reports that `pnpm db:seed <organization-id>` adds to one
 * organization, so its first `GET /reports` has something to show. Delete it
 * once you have real data; nothing in the API depends on these rows.
 *
 * @module
 */

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { PROCESS_OUTPUT } from "../commands/io.ts";
import type { CommandOutput } from "../commands/io.ts";
import { ConfigError, readDatabaseUrl } from "../config.ts";
import type { Env } from "../config.ts";
import { connect } from "./client.ts";
import type { Database } from "./client.ts";
import { reports } from "./schema.ts";

/** A sample report's content. The seed chooses its id and author. */
export interface SampleReport {
  title: string;
  body: string;
}

/** The reports {@linkcode seedReports} adds when it is given none. */
export const SAMPLE_REPORTS: readonly SampleReport[] = [
  { title: "Quarterly revenue", body: "Revenue grew 12% over the last quarter." },
  { title: "Customer interviews", body: "Eight interviews; onboarding came up in six." },
];

/**
 * Adds `samples`, in order, to the organization `organizationId` and returns
 * how many it added. An organization that already has a report is left as it
 * is, so running it twice adds nothing.
 */
export async function seedReports(
  db: Database,
  organizationId: string,
  samples: readonly SampleReport[] = SAMPLE_REPORTS,
): Promise<number> {
  const [existing] = await db
    .select({ id: reports.id })
    .from(reports)
    .where(eq(reports.organizationId, organizationId))
    .limit(1);
  if (existing) return 0;
  for (const sample of samples) {
    await db
      .insert(reports)
      .values({ id: randomUUID(), organizationId, createdBy: "seed", ...sample });
  }
  return samples.length;
}

/** `pnpm db:seed <organization-id>`: seeds one organization and returns the exit code. */
export async function runSeed(
  args: readonly string[],
  env: Env,
  output: CommandOutput = PROCESS_OUTPUT,
): Promise<number> {
  const [organizationId] = args;
  let url: string;
  try {
    url = readDatabaseUrl(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    output.err(`${error.message}\n`);
    return 1;
  }
  if (!organizationId) {
    output.err("Name the organization to seed: pnpm db:seed <organization-id>. See README.md.\n");
    return 1;
  }
  const db = connect(url);
  try {
    const added = await seedReports(db, organizationId);
    output.out(
      added > 0
        ? `Added ${added} sample reports to ${organizationId}.\n`
        : `${organizationId} already has reports; added none.\n`,
    );
    return 0;
  } finally {
    await db.$client.end();
  }
}

if (import.meta.main) {
  process.exitCode = await runSeed(process.argv.slice(2), process.env);
}
