/**
 * Sample reports that `deno task db:seed <organization-id>` adds to one
 * organization, so its first `GET /reports` has something to show. `demo.ts`
 * seeds its organizations the same way. Delete it once you have real data;
 * nothing in the API depends on these rows.
 *
 * @module
 */

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

import { getEnv } from "@udibo/juniper/utils/env";

import { reports } from "./schema.ts";

/** A sample report's content. The seed chooses its id and author. */
export interface SampleReport {
  title: string;
  body: string;
}

/** The reports {@linkcode seedReports} adds when it is given none. */
export const SAMPLE_REPORTS: SampleReport[] = [
  {
    title: "Quarterly revenue",
    body: "Revenue grew 12% over the last quarter.",
  },
  {
    title: "Customer interviews",
    body: "Eight interviews; onboarding came up in six.",
  },
];

/**
 * Adds `samples`, in order, to the organization with id `organizationId` in
 * the database at `url`, and returns how many it added. An organization that
 * already has a report is left as it is, so running it twice adds nothing.
 */
export async function seedReports(
  url: string,
  organizationId: string,
  samples: SampleReport[] = SAMPLE_REPORTS,
): Promise<number> {
  const db = drizzle({ connection: url, casing: "snake_case" });
  try {
    const [existing] = await db.select({ id: reports.id }).from(reports)
      .where(eq(reports.organizationId, organizationId)).limit(1);
    if (existing) return 0;
    for (const sample of samples) {
      await db.insert(reports).values({
        id: crypto.randomUUID(),
        organizationId,
        createdBy: "seed",
        ...sample,
      });
    }
    return samples.length;
  } finally {
    await db.$client.end();
  }
}

if (import.meta.main) {
  const url = getEnv("DATABASE_URL");
  const [organizationId] = Deno.args;
  if (!url || !organizationId) {
    console.error(
      "Name the organization to seed: deno task db:seed <organization-id>, with DATABASE_URL set. See README.md.",
    );
    Deno.exit(1);
  }
  const added = await seedReports(url, organizationId);
  console.log(
    added > 0
      ? `Added ${added} sample reports to ${organizationId}.`
      : `${organizationId} already has reports; added none.`,
  );
}
