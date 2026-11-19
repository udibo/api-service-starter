import { randomUUID } from "node:crypto";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";

import type { Hono } from "hono";
import { inspectRoutes } from "hono/dev";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";

import { serveFakeTenant } from "../test/fake-tenant.ts";
import type { ServedTenant } from "../test/fake-tenant.ts";
import { createServerApp, MAX_REPORT_BYTES, rootCauseOf } from "./app.ts";
import type { ServerLog } from "./app.ts";
import { readConfig } from "./config.ts";
import { reportStore } from "./data/reports.ts";
import { connect } from "./db/client.ts";
import { REPORT_TYPE, REPORTS_READ, REPORTS_WRITE } from "./vocabulary.ts";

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

const API_URL = "http://api.localhost";
const CLIENT_ID = "reports-client";
const ACME = `org-acme-${randomUUID().slice(0, 8)}`;
const GLOBEX = `org-globex-${randomUUID().slice(0, 8)}`;
const LOOKALIKE = `org-lookalike-${randomUUID().slice(0, 8)}`;
const WRITERS = `org-writers-${randomUUID().slice(0, 8)}`;
const EVERY_METHOD = ["GET", "POST", "PUT", "PATCH", "DELETE"];

const db = connect(inject("templateDatabaseUrl"));
const store = reportStore(db);
const logged: { requests: string[]; errors: unknown[] } = { requests: [], errors: [] };
const LOG: ServerLog = {
  request: (line) => logged.requests.push(line),
  error: (error) => logged.errors.push(error),
};

let served: ServedTenant;
let app: Hono;
let acmeShared: string;
let acmeOther: string;
let globexReport: string;

/**
 * Adds a row in `organizationId` for each route whose path takes a parameter,
 * and returns a path that names it, keyed by the route's path as the app
 * registers it. Add a row here in the same change that adds such a route: a
 * route with no permission check answers `404` for an id that does not exist,
 * just as a refusal does, so only a real row shows whether it checks one.
 */
async function seedRowsToProbe(organizationId: string): Promise<Record<string, string>> {
  const report = await store.add(organizationId, "route-guard", { title: "Route guard", body: "" });
  return { "/reports/:id": `/reports/${report.id}` };
}

function isExempt(exempt: string[], method: string, path: string): boolean {
  return exempt.includes(`${method} ${path}`);
}

function routesWithoutRow(
  routed: Hono,
  exempt: string[],
  rowPaths: Record<string, string>,
): string[] {
  return [
    ...new Set(
      inspectRoutes(routed)
        .filter(
          ({ method, path, isMiddleware }) =>
            !isMiddleware &&
            /[:*]/.test(path) &&
            !(path in rowPaths) &&
            !isExempt(exempt, method, path),
        )
        .map(({ method, path }) => `${method} ${path}`),
    ),
  ];
}

function probesOf(
  routed: Hono,
  exempt: string[],
  rowPaths: Record<string, string>,
): { method: string; path: string }[] {
  const probes = new Set(
    routed.routes
      .filter(({ method, path }) => !isExempt(exempt, method, path))
      .flatMap(({ method, path }) =>
        (method === "ALL" ? EVERY_METHOD : [method]).map(
          (verb) => `${verb} ${rowPaths[path] ?? path.replace(/:[^/]+|\*/g, "probe")}`,
        ),
      ),
  );
  return [...probes].map((probe) => {
    const [method = "", path = ""] = probe.split(" ");
    return { method, path };
  });
}

interface Answer {
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
}

async function call(
  path: string,
  options: {
    token?: string;
    method?: string;
    json?: unknown;
    body?: string;
    headers?: Record<string, string>;
    on?: Hono;
  } = {},
): Promise<Answer> {
  const headers = new Headers({ host: new URL(API_URL).host, ...options.headers });
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  let body = options.body;
  if (options.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.json);
  }
  const response = await (options.on ?? app).request(`${API_URL}${path}`, {
    method: options.method ?? (body === undefined ? "GET" : "POST"),
    headers,
    ...(body === undefined ? {} : { body }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    headers: response.headers,
  };
}

const tokenFor = (userId: string, options: { clientId?: string; scope?: string } = {}) =>
  served.tenant.issueAccessToken({
    clientId: options.clientId ?? CLIENT_ID,
    userId,
    ...(options.scope ? { scope: options.scope } : {}),
  });

const idsOf = (body: Record<string, unknown>) =>
  (body.reports as { id: string }[]).map((report) => report.id);

beforeAll(async () => {
  served = await serveFakeTenant();
  const { tenant } = served;
  await tenant.addClient({
    id: CLIENT_ID,
    redirectUris: ["http://127.0.0.1/callback"],
    accessTokenFormat: "jwt",
    audience: API_URL,
  });
  await tenant.addClient({
    id: "another-api",
    redirectUris: ["http://127.0.0.1/callback"],
    accessTokenFormat: "jwt",
    audience: `${API_URL}/another-api`,
  });
  for (const id of ["analyst", "reader", "member", "outsider", "impostor", "writer"]) {
    await tenant.addUser({ id, username: id });
  }
  await tenant.addUser({ id: "roamer", username: "roamer", permissions: [REPORTS_READ] });
  tenant.addOrganization({ id: ACME, slug: "acme" });
  tenant.addOrganization({ id: GLOBEX, slug: "globex" });
  tenant.addOrganization({ id: LOOKALIKE, slug: ACME });
  tenant.addOrganization({ id: WRITERS, slug: "writers" });
  tenant.addMember(WRITERS, "writer", { permissions: [REPORTS_READ, "reports:write"] });
  tenant.addMember(ACME, "analyst", { permissions: [REPORTS_READ, REPORTS_WRITE] });
  tenant.addMember(ACME, "reader", { permissions: [REPORTS_READ] });
  tenant.addMember(ACME, "member");
  tenant.addMember(GLOBEX, "outsider", { permissions: [REPORTS_READ] });
  tenant.addMember(LOOKALIKE, "impostor", { permissions: [REPORTS_READ] });
  tenant.addMember(ACME, "roamer");
  tenant.addMember(GLOBEX, "roamer");
  tenant.registerResourceType(REPORT_TYPE);

  acmeShared = (await store.add(ACME, "seed", { title: "Acme shared", body: "" })).id;
  acmeOther = (await store.add(ACME, "seed", { title: "Acme other", body: "" })).id;
  globexReport = (await store.add(GLOBEX, "seed", { title: "Globex report", body: "" })).id;
  tenant.grant({
    resource: { type: REPORT_TYPE, id: acmeShared },
    subject: { type: "user", id: "member" },
    permissions: [REPORTS_READ],
  });

  app = createServerApp(
    readConfig({ UDIBO_ISSUER: served.issuer, API_URL, DATABASE_URL: "postgres://unused" }),
    db,
    LOG,
  );
});

afterAll(async () => {
  await served?.close();
  await db.$client.end();
});

describe("every route but the public ones", () => {
  let rowPaths: Record<string, string>;
  const ROUTE_GUARD = `org-route-guard-${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    await served.tenant.addUser({ id: "no-permission", username: "no-permission" });
    served.tenant.addOrganization({ id: ROUTE_GUARD, slug: "route-guard" });
    served.tenant.addMember(ROUTE_GUARD, "no-permission");
    rowPaths = await seedRowsToProbe(ROUTE_GUARD);
  });

  async function answers(
    probes: { method: string; path: string }[],
    token?: string,
  ): Promise<string[]> {
    const answered: string[] = [];
    for (const { method, path } of probes) {
      const { status } = await call(path, { method, ...(token ? { token } : {}) });
      answered.push(`${method} ${path} answered ${status}`);
    }
    return answered;
  }

  it("calls each route that takes a parameter on a row that exists", () => {
    expect(
      routesWithoutRow(app, [...PUBLIC_ROUTES, ...MEMBER_ROUTES], rowPaths),
      "a route takes a parameter that seedRowsToProbe adds no row for: add one there and return its path",
    ).toEqual([]);
  });

  it("refuses a caller without a token", async () => {
    const probes = probesOf(app, PUBLIC_ROUTES, rowPaths);
    expect(probes.some(({ path }) => path.startsWith("/reports"))).toBe(true);
    expect(
      (await answers(probes)).filter((line) => !line.endsWith(" 401")),
      'a route outside PUBLIC_ROUTES answered a caller with no token: register it after app.route("/", api), or list it as public on purpose',
    ).toEqual([]);
  });

  it("refuses a member of an organization who holds no permission", async () => {
    const token = await tokenFor("no-permission");
    const refused = / (403|404|405)$/;
    expect(
      (await answers(probesOf(app, [...PUBLIC_ROUTES, ...MEMBER_ROUTES], rowPaths), token)).filter(
        (line) => !refused.test(line),
      ),
      "a route answered a member who holds no permission: check a permission on it, such as resourceServer.require({ permission }), or list it in MEMBER_ROUTES on purpose",
    ).toEqual([]);
  });
});

describe("the reports API", () => {
  it("refuses a caller with no token", async () => {
    const { status, headers } = await call("/reports");
    expect(status).toBe(401);
    expect(headers.get("www-authenticate")).toContain("Bearer");
    expect(headers.get("cache-control")).toBe("no-store");
  });

  it("answers an organization's reports to its member holding reports:read", async () => {
    const token = await tokenFor("reader");
    const { status, body, headers } = await call("/reports", { token });
    expect(status).toBe(200);
    expect(headers.get("cache-control")).toBe("no-store");
    expect(body.organizationId).toBe(ACME);
    expect(idsOf(body).sort()).toEqual([acmeShared, acmeOther].sort());
    const one = await call(`/reports/${acmeOther}`, { token });
    expect(one.status).toBe(200);
    expect((one.body.report as { id: string }).id).toBe(acmeOther);
  });

  it("refuses a member without reports:read", async () => {
    expect((await call("/reports", { token: await tokenFor("member") })).status).toBe(403);
  });

  it("gives another organization's member only that organization's reports", async () => {
    const { status, body } = await call("/reports", { token: await tokenFor("outsider") });
    expect(status).toBe(200);
    expect(body.organizationId).toBe(GLOBEX);
    expect(idsOf(body)).toEqual([globexReport]);
  });

  it("scopes by organization id, so a slug spelling another organization's id reads none of its reports", async () => {
    const { status, body } = await call("/reports", { token: await tokenFor("impostor") });
    expect(status).toBe(200);
    expect(body).toEqual({ organizationId: LOOKALIKE, reports: [] });
  });

  it("refuses a token that names no organization", async () => {
    const { status, body } = await call("/reports", { token: await tokenFor("roamer") });
    expect(
      status,
      "roamer holds reports:read tenant-wide, so with no organization there is no customer to scope the reports to",
    ).toBe(403);
    expect(String(body.error_description)).toContain("Requires an organization");
  });

  it("refuses a token without the openid scope", async () => {
    const token = await tokenFor("reader", { scope: "profile" });
    expect((await call("/reports", { token })).status).toBe(403);
  });

  it("refuses a token issued for another audience", async () => {
    const token = await tokenFor("reader", { clientId: "another-api" });
    expect((await call("/reports", { token })).status).toBe(401);
  });

  it("refuses a previously accepted token at its signed expiry, with no clock leeway", async () => {
    const token = await tokenFor("reader");
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    ) as { exp: number };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(payload.exp * 1000 - 2000);
      expect((await call("/reports", { token })).status).toBe(200);
      vi.setSystemTime(payload.exp * 1000 + 1000);
      expect(
        (await call("/reports", { token })).status,
        "a second past its exp, any leeway would still accept it",
      ).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers a report to a member it is shared with, and no other report", async () => {
    const token = await tokenFor("member");
    const shared = await call(`/reports/${acmeShared}`, { token });
    expect(shared.status).toBe(200);
    expect((shared.body.report as { id: string }).id).toBe(acmeShared);
    expect((await call(`/reports/${acmeOther}`, { token })).status).toBe(404);
  });

  it("answers another organization's report exactly as an unknown one", async () => {
    const token = await tokenFor("outsider");
    const foreign = await call(`/reports/${acmeShared}`, { token });
    const unknown = await call(`/reports/${randomUUID()}`, { token });
    expect(foreign.status).toBe(404);
    expect({ status: foreign.status, body: foreign.body }).toEqual({
      status: unknown.status,
      body: unknown.body,
    });
  });

  it("adds a report to the caller's organization, whatever the body names", async () => {
    const title = `Report ${randomUUID()}`;
    const acmeBefore = idsOf((await call("/reports", { token: await tokenFor("reader") })).body);
    const created = await call("/reports", {
      token: await tokenFor("writer"),
      json: { id: "chosen", organizationId: GLOBEX, title: `  ${title}  ` },
    });
    expect(created.status).toBe(201);
    expect(created.body.organizationId).toBe(WRITERS);
    const report = created.body.report as {
      id: string;
      createdBy: string;
      title: string;
      body: string;
    };
    expect(report.id, "the server chooses the id").not.toBe("chosen");
    expect(report.createdBy).toBe("writer");
    expect(report.title).toBe(title);
    expect(report.body).toBe("");
    expect(created.headers.get("location")).toBe(`/reports/${report.id}`);
    expect(idsOf((await call("/reports", { token: await tokenFor("writer") })).body)).toEqual([
      report.id,
    ]);
    expect(idsOf((await call("/reports", { token: await tokenFor("reader") })).body)).toEqual(
      acmeBefore,
    );
    expect(idsOf((await call("/reports", { token: await tokenFor("outsider") })).body)).toEqual([
      globexReport,
    ]);
  });

  it("refuses to add a report without reports:write", async () => {
    const { status } = await call("/reports", {
      token: await tokenFor("reader"),
      json: { title: "Not allowed" },
    });
    expect(status).toBe(403);
  });

  it("refuses an invalid report and an oversized one", async () => {
    const token = await tokenFor("analyst");
    const untitled = await call("/reports", { token, json: { body: "x" } });
    expect(untitled.status).toBe(400);
    expect(untitled.body.error).toBe("invalid_request");
    expect(untitled.body.issues).toEqual([{ path: "title", message: expect.any(String) }]);
    expect((await call("/reports", { token, body: "{" })).status).toBe(400);
    const oversized = await call("/reports", {
      token,
      json: { title: "Big", body: "x".repeat(70 * 1024) },
    });
    expect(oversized.status).toBe(413);
    expect(oversized.body).toEqual({ error: "payload_too_large" });
  });

  it("stops reading an anonymous form body at the report limit, before looking for a token in it", async () => {
    const chunk = new Uint8Array(16 * 1024).fill(0x61);
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 4 * 1024 * 1024) return controller.close();
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    const response = await app.request(`${API_URL}/reports`, {
      method: "POST",
      headers: {
        host: new URL(API_URL).host,
        "content-type": "application/x-www-form-urlencoded",
      },
      body,
      duplex: "half",
    } as RequestInit);
    await response.body?.cancel();
    expect(
      pulled,
      "the resource server reads a form body for an access_token, so a limit after it bounds nothing for a caller with no token",
    ).toBeLessThanOrEqual(MAX_REPORT_BYTES + 2 * chunk.byteLength);
    expect(response.status).toBe(413);
    const declared = await call("/reports", {
      body: "a".repeat(MAX_REPORT_BYTES + 1),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(declared.status).toBe(413);
    expect(declared.body).toEqual({ error: "payload_too_large" });
  });

  it("answers only the methods each route declares", async () => {
    const token = await tokenFor("analyst");
    for (const [path, method, allowed] of [
      ["/reports", "PUT", "GET, POST"],
      ["/reports", "DELETE", "GET, POST"],
      [`/reports/${acmeShared}`, "POST", "GET"],
      [`/reports/${acmeShared}`, "PUT", "GET"],
      [`/reports/${acmeShared}`, "DELETE", "GET"],
    ] as const) {
      const response = await call(path, { token, method });
      expect(response.status, `${method} ${path}`).toBe(405);
      expect(response.headers.get("allow")).toBe(allowed);
      expect(response.body).toEqual({ error: "method_not_allowed" });
    }
  });

  it("answers an id Postgres cannot store exactly as an unknown report", async () => {
    const { status, body } = await call("/reports/bad%00id", { token: await tokenFor("reader") });
    expect({ status, body }).toEqual({ status: 404, body: { error: "not_found" } });
  });

  it("refuses report text Postgres cannot store as an invalid report", async () => {
    const token = await tokenFor("analyst");
    for (const json of [{ title: "bad\u0000title" }, { title: "Fine", body: "bad\u0000body" }]) {
      const { status, body } = await call("/reports", { token, json });
      expect(status, JSON.stringify(json)).toBe(400);
      expect(body.issues).toEqual([
        { path: json.body ? "body" : "title", message: "Must not contain a NUL character" },
      ]);
    }
  });

  it.each([503, 302, 400, 403, 404])(
    "refuses a shared report as a bad gateway when the tenant answers its check %i",
    async (refusal) => {
      served.refuseCheck(refusal);
      try {
        logged.errors.length = 0;
        const { status, body, headers } = await call(`/reports/${acmeShared}`, {
          token: await tokenFor("member"),
        });
        expect(
          status,
          "an unanswered check must never admit the caller, and only a 401 says the token is the problem",
        ).toBe(502);
        expect(body).toEqual({ error: "bad_gateway" });
        expect(headers.get("cache-control")).toBe("no-store");
        expect(logged.errors).toEqual([
          expect.objectContaining({
            name: "TenantUnavailableError",
            message: "The tenant did not answer /api/check",
            cause: expect.any(Error),
          }),
        ]);
      } finally {
        served.refuseCheck(undefined);
      }
    },
  );

  it.each([
    ["60", "60"],
    ["2592000", "2592000"],
    [undefined, null],
    ["Wed, 21 Oct 2026 07:28:00 GMT", null],
    ["-5", null],
    ["1e3", null],
  ])(
    "refuses a shared report with 429 and passes the tenant's Retry-After %s on without admitting the caller",
    async (retryAfter, passedOn) => {
      served.refuseCheck(429, retryAfter === undefined ? {} : { "retry-after": retryAfter });
      try {
        logged.errors.length = 0;
        const { status, body, headers } = await call(`/reports/${acmeShared}`, {
          token: await tokenFor("member"),
        });
        expect(status, "a rate-limited check is not yet, never a gateway error or an allow").toBe(
          429,
        );
        expect(body).toEqual({
          error: "permission_check_refused",
          detail: "The permission check is temporarily refused; try again after Retry-After.",
        });
        expect(headers.get("retry-after")).toBe(passedOn);
        expect(headers.get("cache-control")).toBe("no-store");
        expect(logged.errors).toHaveLength(0);
      } finally {
        served.refuseCheck(undefined);
      }
    },
  );

  it("refuses a shared report with a Bearer challenge when the tenant's check refuses the token", async () => {
    served.refuseCheck(401);
    try {
      const { status, body, headers } = await call(`/reports/${acmeShared}`, {
        token: await tokenFor("member"),
      });
      expect(
        status,
        "a check that refuses the caller's token means the credential is no longer valid, not that the tenant is down",
      ).toBe(401);
      expect(body).toMatchObject({
        error: "invalid_token",
        error_description: "The tenant no longer accepts this token",
      });
      expect(headers.get("www-authenticate")).toContain("Bearer");
      expect(headers.get("www-authenticate")).toContain('error="invalid_token"');
      expect(headers.get("cache-control")).toBe("no-store");
    } finally {
      served.refuseCheck(undefined);
    }
  });

  it("refuses an anonymous request to an unregistered path", async () => {
    const { status, headers } = await call("/unregistered");
    expect(status).toBe(401);
    expect(headers.get("cache-control")).toBe("no-store");
  });

  it("answers an unknown path with a JSON 404", async () => {
    const { status, body, headers } = await call("/nope", { token: await tokenFor("reader") });
    expect(status).toBe(404);
    expect(body).toEqual({ error: "not_found" });
    expect(headers.get("cache-control")).toBe("no-store");
  });

  it("refuses a foreign Host and Origin, and answers its own Origin", async () => {
    for (const host of ["attacker.example", "api.localhost.attacker.example"]) {
      const foreign = await call("/reports", { headers: { host } });
      expect(foreign.status, host).toBe(403);
      expect(foreign.headers.get("cache-control")).toBe("no-store");
      expect(foreign.body).toEqual({ error: "invalid_host" });
    }
    const health = await call("/healthz", { headers: { host: "attacker.example" } });
    expect(
      health.status,
      "a load balancer probes /healthz by address, so it answers any Host",
    ).toBe(200);
    expect(health.body).toEqual({ status: "ok" });
    for (const origin of ["https://attacker.example", "null", `${API_URL}.attacker.example`]) {
      const { status, body } = await call("/reports", { headers: { origin } });
      expect(status).toBe(403);
      expect(body).toEqual({ error: "invalid_origin" });
    }
    const own = await call("/reports", {
      token: await tokenFor("reader"),
      headers: { origin: API_URL },
    });
    expect(own.status).toBe(200);
  });

  it("drains an unread body on an early response under the Node adapter", async () => {
    const incoming = new IncomingMessage(new Socket());
    const request = new Request(`${API_URL}/`, { method: "POST", body: "hello" });
    const response = await app.request(request, undefined, { incoming });
    expect(response.status).toBe(403);
    expect(request.bodyUsed).toBe(true);
    expect(request.body?.locked).toBe(false);
  });

  it("names itself at / without a token", async () => {
    expect((await call("/")).body).toEqual({ service: "reports" });
  });

  it("logs every request without its query values", async () => {
    logged.requests.length = 0;
    const secret = `secret-${randomUUID()}`;
    await call(`/reports?access_token=${secret}`);
    expect(logged.requests.join("\n")).toContain("/reports");
    expect(logged.requests.join("\n")).not.toContain(secret);
  });
});

describe("a server error", () => {
  it("answers uncached JSON and logs the root cause, never the report's contents", async () => {
    const base = new URL(inject("templateDatabaseUrl"));
    base.pathname = `/api_service_missing_${randomUUID().slice(0, 8)}`;
    const missing = connect(base.toString());
    using out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    using err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const broken = createServerApp(
      readConfig({ UDIBO_ISSUER: served.issuer, API_URL, DATABASE_URL: "postgres://unused" }),
      missing,
    );
    const title = `confidential-title-${randomUUID()}`;
    const body = `confidential-body-${randomUUID()}`;
    try {
      const response = await call("/reports", {
        on: broken,
        token: await tokenFor("analyst"),
        json: { title, body },
      });
      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.body).toEqual({ error: "server_error" });
    } finally {
      await missing.$client.end();
    }
    expect(out.mock.calls.some(([text]) => /\/reports.*\n$/.test(String(text)))).toBe(true);
    expect(err).toHaveBeenCalledTimes(1);
    const printed = String(err.mock.calls[0]?.[0]);
    expect(printed.endsWith("\n")).toBe(true);
    expect(printed).toContain(base.pathname.slice(1));
    expect(printed).not.toContain(title);
    expect(printed).not.toContain(body);
    expect(printed).not.toContain("Failed query:");
  });

  it("describes a thrown value that is not an Error as itself", () => {
    expect(rootCauseOf("plain")).toBe("plain");
    const bare = new Error("bare");
    bare.stack = undefined;
    expect(rootCauseOf(new Error("outer", { cause: bare }))).toBe("Error: bare");
  });
});

describe("the database the tests run on", () => {
  it("is the migrated throwaway schema", async () => {
    const client = new Client({ connectionString: inject("templateDatabaseUrl") });
    await client.connect();
    try {
      const { rows } = await client.query<{ schema: string }>("select current_schema() as schema");
      expect(rows[0]?.schema).toMatch(/^test_[0-9a-f]{8}$/);
    } finally {
      await client.end();
    }
  });
});
