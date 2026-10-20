/**
 * The reports each organization keeps in this API. Every query filters by
 * organization id: this API answers every one of your customers, so that
 * filter is what keeps each customer's reports its own.
 *
 * @module
 */

import { randomUUID } from "node:crypto";

import { and, asc, eq } from "drizzle-orm";

import type { Database } from "../db/client.ts";
import { reports } from "../db/schema.ts";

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

/** The organization-scoped report queries {@linkcode reportStore} returns. */
export interface ReportStore {
  /** The organization's reports, oldest first. */
  list(organizationId: string): Promise<Report[]>;
  /**
   * The organization's report with this id, or `undefined` when the id is
   * unknown or belongs to another organization: the two are indistinguishable
   * on purpose. Any string is a valid id to ask about.
   */
  find(organizationId: string, id: string): Promise<Report | undefined>;
  /**
   * Adds a report to the organization and returns it. The id is the server's,
   * never the caller's, so no caller can aim a write at another
   * organization's row.
   */
  add(organizationId: string, createdBy: string, report: NewReport): Promise<Report>;
}

const columns = {
  id: reports.id,
  title: reports.title,
  body: reports.body,
  createdBy: reports.createdBy,
  createdAt: reports.createdAt,
};

/** The report queries on `db`, each scoped by the organization id it is given. */
export function reportStore(db: Database): ReportStore {
  return {
    async list(organizationId) {
      return await db
        .select(columns)
        .from(reports)
        .where(eq(reports.organizationId, organizationId))
        .orderBy(asc(reports.createdAt), asc(reports.id));
    },
    async find(organizationId, id) {
      if (!isStorable(id)) return undefined;
      const [row] = await db
        .select(columns)
        .from(reports)
        .where(and(eq(reports.organizationId, organizationId), eq(reports.id, id)));
      return row;
    },
    async add(organizationId, createdBy, report) {
      const [row] = await db
        .insert(reports)
        .values({
          id: randomUUID(),
          organizationId,
          createdBy,
          title: report.title,
          body: report.body,
        })
        .returning(columns);
      if (!row) throw new Error("Postgres returned no row for the inserted report.");
      return row;
    },
  };
}
