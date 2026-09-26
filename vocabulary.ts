/**
 * The names this API shares with your Udibo Identity tenant. Register each
 * permission and the resource type in your tenant exactly as written here, and
 * rename them here when you make the API yours.
 *
 * @module
 */

/** Lists the reports of the caller's organization, and reads any of them. */
export const REPORTS_READ = "reports:read";

/** Adds a report to the caller's organization. */
export const REPORTS_WRITE = "reports:write";

/**
 * The resource type a grant on one report names. A grant of `reports:read` on
 * one report lets a member of that report's organization read it alone.
 */
export const REPORT_TYPE = "report";
