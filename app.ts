/**
 * The API, unserved: `main.ts` serves it, and `routes.test.ts` imports it to
 * probe every route it registers.
 *
 * Routing is default-deny. `/healthz` and `/` are registered before the
 * protected routes are mounted, and every route `app` registers after that
 * mount answers only a person's token with `openid` that names an
 * organization. Add routes to `api` above the mount, each with its own
 * permission check: `routes.test.ts` fails when a route answers a caller
 * without a token or a member who holds no permission, and a route that takes
 * a parameter needs a row in that test's `seedRowsToProbe`. Add a public route
 * only above the mount, and list it in that test in the same change.
 *
 * @module
 */

import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";

import { checkPermissions } from "@udibo/oauth2/client";
import { requestLogger } from "@udibo/oauth2/hono/log";
import { HonoResourceServer } from "@udibo/oauth2/hono/resource-server";
import {
  InsufficientPermissionsError,
  InvalidTokenError,
} from "@udibo/oauth2/server";
import { JwksTokenReader } from "@udibo/oauth2/server/resource";

import { API_HOST, API_URL, UDIBO_ISSUER } from "@/config.ts";
import {
  addReport,
  isStorable,
  organizationReport,
  organizationReports,
} from "@/data/reports.ts";
import { REPORT_TYPE, REPORTS_READ, REPORTS_WRITE } from "@/vocabulary.ts";

const clockSkewSeconds = 0;
const tokenService = new JwksTokenReader({
  issuer: UDIBO_ISSUER,
  audience: API_URL,
  clockSkewSeconds,
  getClient: (claims) => ({ id: claims.client_id! }),
  getUser: (claims) => claims.sub ? { id: claims.sub } : undefined,
});
const resourceServer = new HonoResourceServer({
  clockSkewSeconds,
  resolve: () => ({ services: { tokenService } }),
});

class TenantUnavailableError extends Error {}

const storable = "Must not contain a NUL character";
const newReport = z.object({
  title: z.string().trim().min(1).max(200).refine(isStorable, storable),
  body: z.string().max(20_000).refine(isStorable, storable).default(""),
});

const requireOrganization: MiddlewareHandler = async (c, next) => {
  const { authorization } = resourceServer.getContext(c);
  if (!authorization.organization?.id) {
    return resourceServer.handleAuthError(
      new InsufficientPermissionsError(
        "Requires an organization: sign in again and choose one",
      ),
    );
  }
  await next();
};

function organizationOf(c: Context): string {
  return resourceServer.getContext(c).authorization.organization!.id;
}

async function grantedOn(
  accessToken: string,
  reportId: string,
): Promise<boolean> {
  let checkStatus: number | undefined;
  try {
    const { results } = await checkPermissions({
      endpoint: `${UDIBO_ISSUER}/api/check`,
      accessToken,
      permissions: REPORTS_READ,
      resource: { type: REPORT_TYPE, id: reportId },
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        checkStatus = response.status;
        return response;
      },
    });
    return results[REPORTS_READ] === true;
  } catch (cause) {
    if (checkStatus === 401) {
      throw new InvalidTokenError("The tenant no longer accepts this token", {
        cause,
      });
    }
    throw new TenantUnavailableError("The tenant did not answer /api/check", {
      cause,
    });
  }
}

function rootCauseOf(error: Error): string {
  let cause = error;
  while (cause.cause instanceof Error) cause = cause.cause;
  return cause.stack ?? `${cause.name}: ${cause.message}`;
}

function allow(methods: string): (c: Context) => Response {
  return (c) => {
    c.header("Allow", methods);
    return c.json({ error: "method_not_allowed" }, 405);
  };
}

/** The API. Serve it with `Deno.serve(app.fetch)`. */
export const app: Hono = new Hono();

app.get("/healthz", (c) => c.json({ status: "ok" }));

app.use(requestLogger());
app.use(async (c, next) => {
  c.header("Cache-Control", "no-store");
  if (c.req.header("host") !== API_HOST) {
    return c.json({ error: "invalid_host" }, 403);
  }
  const origin = c.req.header("origin");
  if (origin !== undefined && origin !== API_URL) {
    return c.json({ error: "invalid_origin" }, 403);
  }
  await next();
  c.header("Cache-Control", "no-store");
});
app.notFound((c) => c.json({ error: "not_found" }, 404));
app.onError((error, c) => {
  if (error instanceof InvalidTokenError) {
    return resourceServer.handleAuthError(error);
  }
  console.error(rootCauseOf(error));
  return error instanceof TenantUnavailableError
    ? c.json({ error: "bad_gateway" }, 502)
    : c.json({ error: "server_error" }, 500);
});

app.get("/", (c) => c.json({ service: "reports" }));

const api = new Hono();
api.use(resourceServer.protect("openid"), requireOrganization);

api.get(
  "/reports",
  resourceServer.require({ permission: REPORTS_READ }),
  async (c) => {
    const organizationId = organizationOf(c);
    return c.json({
      organizationId,
      reports: await organizationReports(organizationId),
    });
  },
);

api.post(
  "/reports",
  resourceServer.require({ permission: REPORTS_WRITE }),
  bodyLimit({
    maxSize: 64 * 1024,
    onError: (c) => c.json({ error: "payload_too_large" }, 413),
  }),
  async (c) => {
    const parsed = newReport.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!parsed.success) {
      return c.json({
        error: "invalid_request",
        issues: parsed.error.issues.map(({ path, message }) => ({
          path: path.map(String).join("."),
          message,
        })),
      }, 400);
    }
    const organizationId = organizationOf(c);
    const report = await addReport(
      organizationId,
      resourceServer.getContext(c).user!.id,
      parsed.data,
    );
    c.header("Location", `/reports/${report.id}`);
    return c.json({ organizationId, report }, 201);
  },
);

api.get("/reports/:id", async (c) => {
  const { authorization, token } = resourceServer.getContext(c);
  const organizationId = organizationOf(c);
  const report = await organizationReport(organizationId, c.req.param("id"));
  const readable = report !== undefined &&
    (authorization.can(REPORTS_READ) ||
      await grantedOn(token.accessToken, report.id));
  if (!readable) return c.json({ error: "not_found" }, 404);
  return c.json({ organizationId, report });
});

api.all("/reports", allow("GET, POST"));
api.all("/reports/:id", allow("GET"));

app.route("/", api);
