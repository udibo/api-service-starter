/**
 * The default-deny check. Every route the app registers, except the ones listed
 * as public, must refuse a caller without a token and a member of an
 * organization who holds no permission. A route that takes a parameter is
 * called on a row that exists in that member's organization. It imports the
 * app in process against a stand-in tenant and a throwaway database on
 * `DATABASE_URL`'s server.
 *
 * It lives in a module of its own because importing the app inside
 * `simulateEnvironment` leaves that simulated environment in place for every
 * later test in the same module.
 *
 * @module
 */

import { assert, assertEquals } from "@std/assert";
import { afterAll, beforeAll, describe, it } from "@std/testing/bdd";
import type { Hono } from "hono";
import { inspectRoutes } from "hono/dev";
import { Client } from "pg";

import { getEnv } from "@udibo/juniper/utils/env";
import { simulateEnvironment } from "@udibo/juniper/utils/testing";
import { createFakeTenant, type FakeTenant } from "@udibo/oauth2/testing";

import { migrateDatabase } from "./db/migrate.ts";
import { REPORT_TYPE } from "./vocabulary.ts";

/**
 * The routes anyone may call without a token, as `METHOD /path`. Add a route
 * here only in the same change that makes it public on purpose.
 */
const PUBLIC_ROUTES = ["GET /", "GET /healthz"];

/**
 * The routes any member of an organization may call without holding a
 * permission, as `METHOD /path`. Add a route here only on purpose.
 */
const MEMBER_ROUTES: string[] = [];

/**
 * Adds a row in `organizationId` for each route whose path takes a parameter,
 * and returns a path that names it, keyed by the route's path as the app
 * registers it. Add a row here in the same change that adds such a route: a
 * route with no permission check answers `404` for an id that does not exist,
 * just as a refusal does, so only a real row shows whether it checks one.
 */
async function seedRowsToProbe(
  organizationId: string,
): Promise<Record<string, string>> {
  const { addReport } = await import("./data/reports.ts");
  const report = await addReport(organizationId, "route-guard", {
    title: "Route guard",
    body: "",
  });
  return { "/reports/:id": `/reports/${report.id}` };
}

const EVERY_METHOD = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const API_URL = "http://api.localhost";
const CLIENT_ID = "route-guard";
const ORGANIZATION = "org-route-guard";

async function onDatabaseServer(sql: string): Promise<void> {
  const maintenance = new URL(getEnv("DATABASE_URL")!);
  maintenance.pathname = "/postgres";
  const client = new Client({ connectionString: maintenance.href });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

function isExempt(exempt: string[], method: string, path: string): boolean {
  return exempt.includes(`${method} ${path}`);
}

function routesWithoutRow(
  app: Hono,
  exempt: string[],
  rowPaths: Record<string, string>,
): string[] {
  return [
    ...new Set(
      inspectRoutes(app)
        .filter(({ method, path, isMiddleware }) =>
          !isMiddleware && /[:*]/.test(path) && !(path in rowPaths) &&
          !isExempt(exempt, method, path)
        )
        .map(({ method, path }) => `${method} ${path}`),
    ),
  ];
}

function probesOf(
  app: Hono,
  exempt: string[],
  rowPaths: Record<string, string>,
): { method: string; path: string }[] {
  const probes = new Set(
    app.routes
      .filter(({ method, path }) => !isExempt(exempt, method, path))
      .flatMap(({ method, path }) =>
        (method === "ALL" ? EVERY_METHOD : [method]).map((verb) =>
          `${verb} ${rowPaths[path] ?? path.replace(/:[^/]+|\*/g, "probe")}`
        )
      ),
  );
  return [...probes].map((probe) => {
    const [method, path] = probe.split(" ");
    return { method, path };
  });
}

describe("every route but the public ones", () => {
  const databaseName = `api_service_routes_test_${
    crypto.randomUUID().slice(0, 8)
  }`;
  let tenantServer: Deno.HttpServer<Deno.NetAddr> | undefined;
  let tenant: FakeTenant;
  let app: Hono;
  let rowPaths: Record<string, string>;
  let closeDatabase: (() => Promise<void>) | undefined;

  async function answers(
    probes: { method: string; path: string }[],
    token?: string,
  ): Promise<string[]> {
    const answered: string[] = [];
    for (const { method, path } of probes) {
      const headers = new Headers({ host: new URL(API_URL).host });
      if (token) headers.set("authorization", `Bearer ${token}`);
      const response = await app.request(`${API_URL}${path}`, {
        method,
        headers,
      });
      await response.body?.cancel();
      answered.push(`${method} ${path} answered ${response.status}`);
    }
    return answered;
  }

  beforeAll(async () => {
    tenantServer = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      (request) => tenant.fetch(request),
    );
    tenant = await createFakeTenant({
      issuer: `http://127.0.0.1:${tenantServer.addr.port}`,
    });
    await tenant.addClient({
      id: CLIENT_ID,
      redirectUris: ["http://127.0.0.1/callback"],
      accessTokenFormat: "jwt",
      audience: API_URL,
    });
    tenant.addOrganization({ id: ORGANIZATION, slug: "route-guard" });
    await tenant.addUser({ id: "no-permission", username: "no-permission" });
    tenant.addMember(ORGANIZATION, "no-permission");
    tenant.registerResourceType(REPORT_TYPE);

    await onDatabaseServer(`CREATE DATABASE "${databaseName}"`);
    const databaseUrl = new URL(getEnv("DATABASE_URL")!);
    databaseUrl.pathname = `/${databaseName}`;
    await migrateDatabase(databaseUrl.href);

    await simulateEnvironment({
      UDIBO_ISSUER: tenant.issuer,
      API_URL,
      DATABASE_URL: databaseUrl.href,
    }, async () => {
      ({ app } = await import("./app.ts"));
      const { db } = await import("./db/mod.ts");
      closeDatabase = () => db.$client.end();
      rowPaths = await seedRowsToProbe(ORGANIZATION);
    })();
  });

  afterAll(async () => {
    await closeDatabase?.();
    await tenantServer?.shutdown();
    await onDatabaseServer(
      `DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`,
    );
  });

  it("calls each route that takes a parameter on a row that exists", () => {
    assertEquals(
      routesWithoutRow(app, [...PUBLIC_ROUTES, ...MEMBER_ROUTES], rowPaths),
      [],
      "a route takes a parameter that seedRowsToProbe adds no row for: add one there and return its path",
    );
  });

  it("refuses a caller without a token", async () => {
    const probes = probesOf(app, PUBLIC_ROUTES, rowPaths);
    assert(
      probes.some(({ path }) => path.startsWith("/reports")),
      "the app should register the protected report routes",
    );
    assertEquals(
      (await answers(probes)).filter((line) => !line.endsWith(" 401")),
      [],
      'a route outside PUBLIC_ROUTES answered a caller with no token: register it after app.route("/", api), or list it as public on purpose',
    );
  });

  it("refuses a member of an organization who holds no permission", async () => {
    const token = await tenant.issueAccessToken({
      clientId: CLIENT_ID,
      userId: "no-permission",
    });
    const refused = / (403|404|405)$/;
    assertEquals(
      (await answers(
        probesOf(app, [...PUBLIC_ROUTES, ...MEMBER_ROUTES], rowPaths),
        token,
      ))
        .filter((line) => !refused.test(line)),
      [],
      "a route answered a member who holds no permission: check a permission on it, such as resourceServer.require({ permission }), or list it in MEMBER_ROUTES on purpose",
    );
  });
});
