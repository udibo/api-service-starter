/**
 * The API as one Hono app. `server/index.ts` serves it; tests drive it
 * directly.
 *
 * Routing is default-deny. `/healthz` and `/` are registered before the
 * protected routes are mounted, and every route registered after that mount
 * answers only a person's token with `openid` that names an organization. Add
 * routes to `api`, each with its own permission check: `app.test.ts` fails
 * when a route answers a caller without a token or a member who holds no
 * permission, and a route that takes a parameter needs a row in that test's
 * `seedRowsToProbe`. Add a public route only above the mount, and list it in
 * that test in the same change.
 *
 * @module
 */

import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";

import { checkPermissions } from "@udibo/oauth2/client";
import { requestLogger } from "@udibo/oauth2/hono/log";
import { HonoResourceServer } from "@udibo/oauth2/hono/resource-server";
import { InsufficientPermissionsError, InvalidTokenError } from "@udibo/oauth2/server";
import { JwksTokenReader } from "@udibo/oauth2/server/resource";

import type { Config } from "./config.ts";
import { isStorable, reportStore } from "./data/reports.ts";
import type { Database } from "./db/client.ts";
import { receiveUnreadBody } from "./unread-body.ts";
import { REPORT_TYPE, REPORTS_READ, REPORTS_WRITE } from "./vocabulary.ts";

/** The client a token was issued to. */
export interface TenantClient {
  id: string;
}

/** The person a token speaks for: its `sub`. */
export interface TenantUser {
  id: string;
}

/** Where the server writes its request log and unexpected errors; stdout and stderr by default. */
export interface ServerLog {
  request: (line: string) => void;
  error: (error: unknown) => void;
}

/** The largest request body, in bytes, any protected route reads, checked before the token is. */
export const MAX_REPORT_BYTES = 64 * 1024;

const CLOCK_SKEW_SECONDS = 0;

class TenantUnavailableError extends Error {
  override name = "TenantUnavailableError";
}

class CheckRefusedError extends Error {
  override name = "CheckRefusedError";
  retryAfter: string | undefined;
  constructor(message: string, retryAfter: string | undefined) {
    super(message);
    this.retryAfter = retryAfter;
  }
}

const RETRY_AFTER_SECONDS = /^[0-9]{1,9}$/;

/**
 * The innermost cause of `error`, as its stack. A failed query wraps the
 * Postgres error in one that quotes the SQL and its bound values, which hold
 * report contents; the root cause names the problem without them.
 */
export function rootCauseOf(error: unknown): string {
  let cause = error;
  while (cause instanceof Error && cause.cause instanceof Error) cause = cause.cause;
  return cause instanceof Error
    ? (cause.stack ?? `${cause.name}: ${cause.message}`)
    : String(cause);
}

const DEFAULT_LOG: ServerLog = {
  request: (line) => process.stdout.write(`${line}\n`),
  error: (error) => process.stderr.write(`${rootCauseOf(error)}\n`),
};

const STORABLE = "Must not contain a NUL character";
const newReport = z.object({
  title: z.string().trim().min(1).max(200).refine(isStorable, STORABLE),
  body: z.string().max(20_000).refine(isStorable, STORABLE).default(""),
});

function allow(methods: string): (c: Context) => Response {
  return (c) => {
    c.header("Allow", methods);
    return c.json({ error: "method_not_allowed" }, 405);
  };
}

/**
 * Builds the API for `config` on `db`. Every request is logged with its query
 * values redacted; every answer is `Cache-Control: no-store`. An unexpected
 * error answers a bare `500` and logs its root cause, never the request's
 * contents.
 */
export function createServerApp(config: Config, db: Database, log: ServerLog = DEFAULT_LOG): Hono {
  const reports = reportStore(db);
  const tokenReader = new JwksTokenReader<{ client: TenantClient; user: TenantUser }>({
    issuer: config.issuer,
    audience: config.apiUrl,
    clockSkewSeconds: CLOCK_SKEW_SECONDS,
    getClient: (claims) => ({ id: String(claims.client_id) }),
    getUser: (claims) => ({ id: claims.sub }),
  });
  const resourceServer = new HonoResourceServer<{ client: TenantClient; user: TenantUser }>({
    clockSkewSeconds: CLOCK_SKEW_SECONDS,
    resolve: () => ({ services: { tokenService: tokenReader } }),
  });

  const requireOrganization: MiddlewareHandler = async (c, next) => {
    if (!resourceServer.getContext(c).authorization.organization?.id) {
      return resourceServer.handleAuthError(
        new InsufficientPermissionsError("Requires an organization: sign in again and choose one"),
      );
    }
    return await next();
  };

  function organizationOf(c: Context): string {
    return resourceServer.getContext(c).authorization.organization?.id ?? "";
  }

  async function grantedOn(accessToken: string, reportId: string): Promise<boolean> {
    let checkStatus: number | undefined;
    let checkRetryAfter: string | undefined;
    try {
      const { results } = await checkPermissions({
        endpoint: `${config.issuer}/api/check`,
        accessToken,
        permissions: REPORTS_READ,
        resource: { type: REPORT_TYPE, id: reportId },
        fetch: async (input, init) => {
          const response = await fetch(input, init);
          checkStatus = response.status;
          checkRetryAfter = response.headers.get("retry-after") ?? undefined;
          return response;
        },
      });
      return results[REPORTS_READ] === true;
    } catch (cause) {
      if (checkStatus === 401) {
        throw new InvalidTokenError("The tenant no longer accepts this token", { cause });
      }
      if (checkStatus === 429) {
        throw new CheckRefusedError(
          "The tenant refused /api/check for now",
          checkRetryAfter !== undefined && RETRY_AFTER_SECONDS.test(checkRetryAfter)
            ? checkRetryAfter
            : undefined,
        );
      }
      throw new TenantUnavailableError("The tenant did not answer /api/check", { cause });
    }
  }

  const app = new Hono();

  app.use(receiveUnreadBody());
  app.get("/healthz", (c) => c.json({ status: "ok" }));

  app.use(requestLogger(log.request));
  app.use(async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (c.req.header("host") !== config.apiHost) {
      return c.json({ error: "invalid_host" }, 403);
    }
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== config.apiUrl) {
      return c.json({ error: "invalid_origin" }, 403);
    }
    await next();
    c.header("Cache-Control", "no-store");
    return undefined;
  });
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.onError((error, c) => {
    if (error instanceof InvalidTokenError) return resourceServer.handleAuthError(error);
    if (error instanceof CheckRefusedError) {
      if (error.retryAfter !== undefined) c.header("Retry-After", error.retryAfter);
      return c.json(
        {
          error: "permission_check_refused",
          detail: "The permission check is temporarily refused; try again after Retry-After.",
        },
        429,
      );
    }
    log.error(error);
    return error instanceof TenantUnavailableError
      ? c.json({ error: "bad_gateway" }, 502)
      : c.json({ error: "server_error" }, 500);
  });

  app.get("/", (c) => c.json({ service: "reports" }));

  const api = new Hono();
  api.use(
    bodyLimit({
      maxSize: MAX_REPORT_BYTES,
      onError: (c) => c.json({ error: "payload_too_large" }, 413),
    }),
    resourceServer.protect("openid"),
    requireOrganization,
  );

  api.get("/reports", resourceServer.require({ permission: [REPORTS_READ] }), async (c) => {
    const organizationId = organizationOf(c);
    return c.json({ organizationId, reports: await reports.list(organizationId) });
  });

  api.post("/reports", resourceServer.require({ permission: [REPORTS_WRITE] }), async (c) => {
    const parsed = newReport.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return c.json(
        {
          error: "invalid_request",
          issues: parsed.error.issues.map(({ path, message }) => ({
            path: path.map(String).join("."),
            message,
          })),
        },
        400,
      );
    }
    const organizationId = organizationOf(c);
    const report = await reports.add(
      organizationId,
      resourceServer.getContext(c).user?.id ?? "",
      parsed.data,
    );
    c.header("Location", `/reports/${report.id}`);
    return c.json({ organizationId, report }, 201);
  });

  api.get("/reports/:id", async (c) => {
    const { authorization, token } = resourceServer.getContext(c);
    const organizationId = organizationOf(c);
    const report = await reports.find(organizationId, c.req.param("id"));
    const readable =
      report !== undefined &&
      (authorization.can(REPORTS_READ) || (await grantedOn(token.accessToken.expose(), report.id)));
    if (!readable) return c.json({ error: "not_found" }, 404);
    return c.json({ organizationId, report });
  });

  api.all("/reports", allow("GET, POST"));
  api.all("/reports/:id", allow("GET"));

  app.route("/", api);
  return app;
}
