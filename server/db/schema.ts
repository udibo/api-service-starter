/**
 * This API's own table. Replace it with yours, and keep the one shape that
 * matters: a row belongs to an **organization id**. Each of your customers is
 * an organization in your Udibo Identity tenant, and that id is the only thing
 * standing between one customer's data and another's.
 *
 * @module
 */

import { index, snakeCase, text, timestamp } from "drizzle-orm/pg-core";

/**
 * One report, owned by exactly one organization. The id is text rather than a
 * UUID column so any id a caller sends is a valid lookup that simply finds
 * nothing.
 */
export const reports = snakeCase.table(
  "reports",
  {
    id: text().primaryKey(),
    organizationId: text().notNull(),
    title: text().notNull(),
    body: text().notNull(),
    createdBy: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index().on(table.organizationId, table.createdAt)],
);
