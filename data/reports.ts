/**
 * The reports each organization keeps in this API. Every query filters by
 * organization id: this API answers every one of your customers, so that
 * filter is what keeps each customer's reports its own.
 *
 * @module
 */

import { and, asc, eq } from "drizzle-orm";

import { db } from "@/db/mod.ts";
import { reports } from "@/db/schema.ts";

/** One report, as the API returns it. */
export interface Report {
  id: string;
  title: string;
  body: string;
  /** The subject of the person who added it. */
  createdBy: string;
  createdAt: Date;
}

/** What a caller supplies to add a report; everything else is the server's. */
export interface NewReport {
  title: string;
  body: string;
}

/** Whether Postgres can store `text`: its `text` type refuses the NUL character. */
export function isStorable(text: string): boolean {
  return !text.includes("\0");
}

const columns = {
  id: reports.id,
  title: reports.title,
  body: reports.body,
  createdBy: reports.createdBy,
  createdAt: reports.createdAt,
};

/** The organization's reports, oldest first. */
export async function organizationReports(
  organizationId: string,
): Promise<Report[]> {
  return await db.select(columns).from(reports)
    .where(eq(reports.organizationId, organizationId))
    .orderBy(asc(reports.createdAt), asc(reports.id));
}

/**
 * The organization's report with this id, or `undefined` when the id is
 * unknown or belongs to another organization — the two are indistinguishable
 * on purpose. Any string is a valid id to ask about.
 */
export async function organizationReport(
  organizationId: string,
  id: string,
): Promise<Report | undefined> {
  if (!isStorable(id)) return undefined;
  const [row] = await db.select(columns).from(reports)
    .where(
      and(eq(reports.organizationId, organizationId), eq(reports.id, id)),
    );
  return row;
}

/**
 * Adds a report to the organization and returns it. The id is the server's,
 * never the caller's: an id a caller could choose would let them aim a write
 * at a row that belongs to another organization.
 */
export async function addReport(
  organizationId: string,
  createdBy: string,
  report: NewReport,
): Promise<Report> {
  const [row] = await db.insert(reports).values({
    id: crypto.randomUUID(),
    organizationId,
    createdBy,
    title: report.title,
    body: report.body,
  }).returning(columns);
  return row;
}
