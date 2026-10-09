/**
 * This API's own tests, run with `deno task test` against a stand-in for a
 * Udibo Identity tenant from `@udibo/oauth2/testing`. They start the API as a
 * subprocess configured the way the README configures it, on a throwaway
 * database created on `DATABASE_URL`'s server, and call it with tokens the
 * stand-in mints. They run `deno task demo` and `deno task token` the same
 * way. They do not run the reporting command; the stand-in answers its
 * resource-grants call for a client added with `grants: ["client_credentials"]`,
 * a `secret`, `scopes` and `machinePermissions: ["resource_grants.read"]`.
 *
 * @module
 */

import {
  assert,
  assertEquals,
  assertFalse,
  assertMatch,
  assertStringIncludes,
} from "@std/assert";
import { afterAll, beforeAll, describe, it } from "@std/testing/bdd";
import { Client } from "pg";

import { getEnv } from "@udibo/juniper/utils/env";
import { createFakeTenant, type FakeTenant } from "@udibo/oauth2/testing";

import { migrateDatabase } from "./db/migrate.ts";

const CLIENT_ID = "reports-client";
const ACME = "org-acme";
const GLOBEX = "org-globex";
const LOOKALIKE = "org-lookalike";

const PASSTHROUGH_ENV = [
  "PATH",
  "HOME",
  "DENO_DIR",
  "TMPDIR",
  "SystemRoot",
  "USERPROFILE",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
];

function hostEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of PASSTHROUGH_ENV) {
    const value = Deno.env.get(name);
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function closeQuietly(connection: Deno.Conn): void {
  try {
    connection.close();
  } catch (error) {
    if (!(error instanceof Deno.errors.BadResource)) throw error;
  }
}

async function pump(from: Deno.TcpConn, to: Deno.TcpConn): Promise<void> {
  const buffer = new Uint8Array(64 * 1024);
  for (let read; (read = await from.read(buffer)) !== null;) {
    for (let written = 0; written < read;) {
      written += await to.write(buffer.subarray(written, read));
    }
  }
  await to.closeWrite();
}

/**
 * A loopback origin this suite holds for its whole run, relaying each
 * connection byte for byte to the port the app listens on. The app's origin
 * has to exist before the app starts, and a port found free and released for
 * the app to bind can be taken first by any process on the machine, which then
 * answers as this app.
 */
class HeldOrigin {
  readonly #listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  readonly #connections = new Set<Deno.Conn>();
  readonly #relays: Promise<void>[] = [];
  #accepting: Promise<void> = Promise.resolve();

  readonly origin = `http://127.0.0.1:${this.#listener.addr.port}`;

  relayTo(port: number): void {
    this.#accepting = (async () => {
      for await (const client of this.#listener) {
        this.#relays.push(this.#relay(client, port));
      }
    })();
  }

  async #relay(client: Deno.TcpConn, port: number): Promise<void> {
    this.#connections.add(client);
    const app = await Deno.connect({ hostname: "127.0.0.1", port }).catch(
      () => null,
    );
    if (!app) return closeQuietly(client);
    this.#connections.add(app);
    try {
      await Promise.all([pump(client, app), pump(app, client)]).catch(() =>
        undefined
      );
    } finally {
      closeQuietly(client);
      closeQuietly(app);
    }
  }

  async close(): Promise<void> {
    this.#listener.close();
    await this.#accepting;
    this.#connections.forEach(closeQuietly);
    await Promise.allSettled(this.#relays);
    this.#connections.forEach(closeQuietly);
  }
}

/**
 * Echoes a child's stderr and resolves with the port named by the
 * `Listening on` line `Deno.serve` prints once it has bound, or rejects if the
 * child exits or `timeoutMs` passes before it prints one.
 */
function listeningPort(
  child: Deno.ChildProcess,
  timeoutMs: number,
  onOutput?: (text: string) => void,
): { port: Promise<number>; echoed: Promise<void> } {
  const { promise: port, resolve, reject } = Promise.withResolvers<number>();
  AbortSignal.timeout(timeoutMs).addEventListener("abort", () =>
    reject(
      new Error(`the app did not print Listening on within ${timeoutMs}ms`),
    ));
  const [echo, scan] = child.stderr.tee();
  const echoed = echo.pipeTo(
    new WritableStream({
      async write(chunk) {
        onOutput?.(new TextDecoder().decode(chunk));
        for (let written = 0; written < chunk.length;) {
          written += await Deno.stderr.write(chunk.subarray(written));
        }
      },
    }),
  );
  (async () => {
    let text = "";
    for await (const chunk of scan.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      const listening = text.match(
        /Listening on http:\/\/127\.0\.0\.1:(\d+)\//,
      );
      if (listening) return resolve(Number(listening[1]));
    }
    reject(new Error("the app exited before it listened; see its stderr"));
  })();
  return { port, echoed };
}

/**
 * A child's stdout, read as it arrives. {@linkcode Output.until} waits for a
 * pattern; {@linkcode Output.close} drains the rest, so a child that keeps
 * logging never blocks on a full pipe.
 */
class Output {
  readonly #reader: ReadableStreamDefaultReader<string>;
  #text = "";

  constructor(stream: ReadableStream<Uint8Array<ArrayBuffer>>) {
    this.#reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  }

  /** Everything read so far. */
  get text(): string {
    return this.#text;
  }

  async until(pattern: RegExp, timeoutMs = 30_000): Promise<RegExpMatchArray> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const match = this.#text.match(pattern);
      if (match) return match;
      if (Date.now() > deadline) {
        throw new Error(`no ${pattern} in output:\n${this.#text}`);
      }
      const { value, done } = await this.#reader.read();
      if (done) throw new Error(`exited before ${pattern}:\n${this.#text}`);
      this.#text += value;
    }
  }

  async close(): Promise<void> {
    let chunk = await this.#reader.read();
    while (!chunk.done) chunk = await this.#reader.read();
  }
}

async function stop(child: Deno.ChildProcess): Promise<void> {
  try {
    child.kill();
  } catch (error) {
    const exited = error instanceof TypeError ||
      error instanceof Deno.errors.NotFound;
    if (!exited) throw error;
  }
  await child.status;
}

async function onDatabaseServer(
  sql: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
  const maintenance = new URL(getEnv("DATABASE_URL")!);
  maintenance.pathname = "/postgres";
  const client = new Client({ connectionString: maintenance.href });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows;
  } finally {
    await client.end();
  }
}

function databaseNamed(name: string): string {
  const url = new URL(getEnv("DATABASE_URL")!);
  url.pathname = `/${name}`;
  return url.href;
}

describe("the reports API", () => {
  let tenant: FakeTenant;
  let tenantServer: Deno.HttpServer<Deno.NetAddr>;
  let app: Deno.ChildProcess;
  let appStderr: Promise<void>;
  let heldOrigin: HeldOrigin;
  let api: string;
  let appLog = "";
  let onAppLog: (() => void) | undefined;
  let checkRefusal: number | undefined;
  const databaseName = `api_service_test_${crypto.randomUUID().slice(0, 8)}`;
  const acmeShared = `acme-${crypto.randomUUID()}`;
  const acmeOther = `acme-${crypto.randomUUID()}`;
  const globexReport = `globex-${crypto.randomUUID()}`;

  async function seed(databaseUrl: string): Promise<void> {
    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      for (
        const [id, organizationId, title] of [
          [acmeShared, ACME, "Acme shared"],
          [acmeOther, ACME, "Acme other"],
          [globexReport, GLOBEX, "Globex report"],
        ]
      ) {
        await client.query(
          "INSERT INTO reports (id, organization_id, title, body, created_by) VALUES ($1, $2, $3, '', 'seed')",
          [id, organizationId, title],
        );
      }
    } finally {
      await client.end();
    }
  }

  async function setUp(): Promise<void> {
    tenantServer = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      (request) =>
        checkRefusal === undefined ||
          !new URL(request.url).pathname.startsWith("/api/check")
          ? tenant.fetch(request)
          : new Response(null, { status: checkRefusal }),
    );
    tenant = await createFakeTenant({
      issuer: `http://127.0.0.1:${tenantServer.addr.port}`,
    });
    heldOrigin = new HeldOrigin();
    api = heldOrigin.origin;
    await tenant.addClient({
      id: CLIENT_ID,
      redirectUris: ["http://127.0.0.1/callback"],
      accessTokenFormat: "jwt",
      audience: api,
    });
    await tenant.addClient({
      id: "another-api",
      redirectUris: ["http://127.0.0.1/callback"],
      accessTokenFormat: "jwt",
      audience: "http://127.0.0.1/another-api",
    });
    for (const id of ["analyst", "reader", "member", "outsider", "impostor"]) {
      await tenant.addUser({ id, username: id });
    }
    await tenant.addUser({
      id: "roamer",
      username: "roamer",
      permissions: ["reports:read"],
    });
    tenant.addOrganization({ id: ACME, slug: "acme" });
    tenant.addOrganization({ id: GLOBEX, slug: "globex" });
    tenant.addOrganization({ id: LOOKALIKE, slug: ACME });
    tenant.addMember(ACME, "analyst", {
      permissions: ["reports:read", "reports:write"],
    });
    tenant.addMember(ACME, "reader", { permissions: ["reports:read"] });
    tenant.addMember(ACME, "member");
    tenant.addMember(GLOBEX, "outsider", { permissions: ["reports:read"] });
    tenant.addMember(LOOKALIKE, "impostor", { permissions: ["reports:read"] });
    tenant.addMember(ACME, "roamer");
    tenant.addMember(GLOBEX, "roamer");
    tenant.registerResourceType("report");
    tenant.grant({
      resource: { type: "report", id: acmeShared },
      subject: { type: "user", id: "member" },
      permissions: ["reports:read"],
    });

    await onDatabaseServer(`CREATE DATABASE "${databaseName}"`);
    const databaseUrl = databaseNamed(databaseName);
    await migrateDatabase(databaseUrl);
    await seed(databaseUrl);

    app = new Deno.Command(Deno.execPath(), {
      args: ["run", "-P=serve", "main.ts"],
      cwd: import.meta.dirname,
      env: {
        UDIBO_ISSUER: tenant.issuer,
        API_URL: api,
        DATABASE_URL: databaseUrl,
        DENO_SERVE_ADDRESS: "tcp:127.0.0.1:0",
        OTEL_DENO: "false",
      },
      stdout: "null",
      stderr: "piped",
    }).spawn();
    const listening = listeningPort(app, 10_000, (text) => {
      appLog += text;
      onAppLog?.();
    });
    appStderr = listening.echoed;
    heldOrigin.relayTo(await listening.port);
  }

  async function tearDown(): Promise<void> {
    await heldOrigin?.close();
    if (app) await stop(app);
    await appStderr;
    await tenantServer?.shutdown();
    await onDatabaseServer(
      `DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`,
    );
  }

  beforeAll(async () => {
    try {
      await setUp();
    } catch (error) {
      await tearDown();
      throw error;
    }
  });

  afterAll(tearDown);

  const tokenFor = (
    userId: string,
    options: { clientId?: string; scope?: string } = {},
  ) =>
    tenant.issueAccessToken({
      clientId: options.clientId ?? CLIENT_ID,
      userId,
      scope: options.scope,
    });

  async function call(
    path: string,
    options: {
      token?: string;
      method?: string;
      json?: unknown;
      body?: string;
      headers?: Record<string, string>;
    } = {},
  ): Promise<{
    status: number;
    body: Record<string, unknown>;
    headers: Headers;
  }> {
    const headers = new Headers(options.headers);
    if (options.token) headers.set("authorization", `Bearer ${options.token}`);
    let body = options.body;
    if (options.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(options.json);
    }
    const response = await fetch(`${api}${path}`, {
      method: options.method ?? (body === undefined ? "GET" : "POST"),
      headers,
      body,
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text ? JSON.parse(text) : {},
      headers: response.headers,
    };
  }

  const idsOf = (body: Record<string, unknown>) =>
    (body.reports as { id: string }[]).map((report) => report.id);

  it("refuses a caller with no token", async () => {
    const { status, headers } = await call("/reports");
    assertEquals(status, 401);
    assertStringIncludes(headers.get("www-authenticate") ?? "", "Bearer");
    assertEquals(headers.get("cache-control"), "no-store");
  });

  it("answers an organization's reports to its member holding reports:read", async () => {
    const token = await tokenFor("reader");
    const { status, body, headers } = await call("/reports", { token });
    assertEquals(status, 200);
    assertEquals(headers.get("cache-control"), "no-store");
    assertEquals(body.organizationId, ACME);
    assertEquals(idsOf(body).sort(), [acmeShared, acmeOther].sort());
    const one = await call(`/reports/${acmeOther}`, { token });
    assertEquals(one.status, 200);
    assertEquals((one.body.report as { id: string }).id, acmeOther);
  });

  it("refuses a member without reports:read", async () => {
    const { status } = await call("/reports", {
      token: await tokenFor("member"),
    });
    assertEquals(status, 403);
  });

  it("gives another organization's member only that organization's reports", async () => {
    const { status, body } = await call("/reports", {
      token: await tokenFor("outsider"),
    });
    assertEquals(status, 200);
    assertEquals(body.organizationId, GLOBEX);
    assertEquals(idsOf(body), [globexReport]);
  });

  it("scopes by organization id, so a slug spelling another organization's id reads none of its reports", async () => {
    const { status, body } = await call("/reports", {
      token: await tokenFor("impostor"),
    });
    assertEquals(status, 200);
    assertEquals(body, { organizationId: LOOKALIKE, reports: [] });
  });

  it("refuses a token that names no organization", async () => {
    const { status, body } = await call("/reports", {
      token: await tokenFor("roamer"),
    });
    assertEquals(
      status,
      403,
      "roamer holds reports:read tenant-wide, so with no organization there is no customer to scope the reports to",
    );
    assertStringIncludes(
      String(body.error_description),
      "Requires an organization",
    );
  });

  it("refuses a token without the openid scope", async () => {
    const token = await tokenFor("reader", { scope: "profile" });
    assertEquals((await call("/reports", { token })).status, 403);
  });

  it("refuses a token issued for another audience", async () => {
    const token = await tokenFor("reader", { clientId: "another-api" });
    assertEquals((await call("/reports", { token })).status, 401);
  });

  it("answers a report to a member it is shared with, and no other report", async () => {
    const token = await tokenFor("member");
    const shared = await call(`/reports/${acmeShared}`, { token });
    assertEquals(shared.status, 200);
    assertEquals(
      (shared.body.report as { id: string }).id,
      acmeShared,
    );
    const other = await call(`/reports/${acmeOther}`, { token });
    assertEquals(other.status, 404);
  });

  it("answers another organization's report exactly as an unknown one", async () => {
    const token = await tokenFor("outsider");
    const foreign = await call(`/reports/${acmeShared}`, { token });
    const unknown = await call(`/reports/${crypto.randomUUID()}`, { token });
    assertEquals(foreign.status, 404);
    assertEquals(
      { status: foreign.status, body: foreign.body },
      { status: unknown.status, body: unknown.body },
    );
  });

  it("adds a report to the caller's organization, whatever the body names", async () => {
    const title = `Report ${crypto.randomUUID()}`;
    const created = await call("/reports", {
      token: await tokenFor("analyst"),
      json: { id: "chosen", organizationId: GLOBEX, title, body: "Numbers." },
    });
    assertEquals(created.status, 201);
    assertEquals(created.body.organizationId, ACME);
    const report = created.body.report as { id: string; createdBy: string };
    assert(report.id !== "chosen", "the server chooses the id");
    assertEquals(report.createdBy, "analyst");
    assertEquals(created.headers.get("location"), `/reports/${report.id}`);
    const acme = await call("/reports", { token: await tokenFor("reader") });
    assert(idsOf(acme.body).includes(report.id));
    const globex = await call("/reports", {
      token: await tokenFor("outsider"),
    });
    assertEquals(idsOf(globex.body), [globexReport]);
  });

  it("seeds sample reports into the named organization alone, and only once", async () => {
    const databaseUrl = databaseNamed(databaseName);
    const countsByOrganization = async () => {
      const client = new Client({ connectionString: databaseUrl });
      await client.connect();
      try {
        const { rows } = await client.query<
          { organization_id: string; reports: number }
        >(
          "SELECT organization_id, count(*)::int AS reports FROM reports GROUP BY organization_id ORDER BY organization_id",
        );
        return Object.fromEntries(
          rows.map((row) => [row.organization_id, row.reports]),
        );
      } finally {
        await client.end();
      }
    };
    const seeded = `org-seeded-${crypto.randomUUID()}`;
    const before = await countsByOrganization();
    const printed = [];
    for (let run = 0; run < 2; run++) {
      const { code, stdout } = await new Deno.Command(Deno.execPath(), {
        args: ["run", "-P=db", "db/seed.ts", seeded],
        cwd: import.meta.dirname,
        env: { DATABASE_URL: databaseUrl, OTEL_DENO: "false" },
        stdout: "piped",
        stderr: "inherit",
      }).output();
      assertEquals(code, 0);
      printed.push(new TextDecoder().decode(stdout));
    }
    assertEquals(printed, [
      `Added 2 sample reports to ${seeded}.\n`,
      `${seeded} already has reports; added none.\n`,
    ]);
    assertEquals(await countsByOrganization(), { ...before, [seeded]: 2 });
  });

  it("refuses to add a report without reports:write", async () => {
    const { status } = await call("/reports", {
      token: await tokenFor("reader"),
      json: { title: "Not allowed" },
    });
    assertEquals(status, 403);
  });

  it("refuses an invalid report and an oversized one", async () => {
    const token = await tokenFor("analyst");
    const untitled = await call("/reports", { token, json: { body: "x" } });
    assertEquals(untitled.status, 400);
    assertEquals(untitled.body.error, "invalid_request");
    const unparsable = await call("/reports", { token, body: "{" });
    assertEquals(unparsable.status, 400);
    const oversized = await call("/reports", {
      token,
      json: { title: "Big", body: "x".repeat(70 * 1024) },
    });
    assertEquals(oversized.status, 413);
  });

  it("answers only the methods each route declares", async () => {
    const token = await tokenFor("analyst");
    for (
      const [path, method, allow] of [
        ["/reports", "PUT", "GET, POST"],
        ["/reports", "DELETE", "GET, POST"],
        [`/reports/${acmeShared}`, "POST", "GET"],
        [`/reports/${acmeShared}`, "DELETE", "GET"],
      ]
    ) {
      const response = await call(path, { token, method });
      assertEquals(response.status, 405, `${method} ${path}`);
      assertEquals(response.headers.get("allow"), allow);
      assertEquals(response.body, { error: "method_not_allowed" });
    }
  });

  it("answers an id Postgres cannot store exactly as an unknown report", async () => {
    const { status, body } = await call("/reports/bad%00id", {
      token: await tokenFor("reader"),
    });
    assertEquals({ status, body }, {
      status: 404,
      body: { error: "not_found" },
    });
  });

  it("refuses report text Postgres cannot store as an invalid report", async () => {
    const token = await tokenFor("analyst");
    for (
      const json of [{ title: "bad\u0000title" }, {
        title: "Fine",
        body: "bad\u0000body",
      }]
    ) {
      const { status, body } = await call("/reports", { token, json });
      assertEquals(status, 400, JSON.stringify(json));
      assertEquals(body.error, "invalid_request");
    }
  });

  it("refuses a shared report when the tenant cannot answer its check", async () => {
    checkRefusal = 503;
    try {
      const { status, body, headers } = await call(`/reports/${acmeShared}`, {
        token: await tokenFor("member"),
      });
      assertEquals(
        status,
        502,
        "an unanswered check must never admit the caller",
      );
      assertEquals(body, { error: "bad_gateway" });
      assertEquals(headers.get("cache-control"), "no-store");
    } finally {
      checkRefusal = undefined;
    }
  });

  it("refuses a shared report with a Bearer challenge when the tenant's check refuses the token", async () => {
    checkRefusal = 401;
    try {
      const { status, body, headers } = await call(`/reports/${acmeShared}`, {
        token: await tokenFor("member"),
      });
      assertEquals(
        status,
        401,
        "a check that refuses the caller's token means the credential is no longer valid, not that the tenant is down",
      );
      assertEquals(body.error, "invalid_token");
      const challenge = headers.get("www-authenticate") ?? "";
      assertStringIncludes(challenge, "Bearer");
      assertStringIncludes(challenge, 'error="invalid_token"');
      assertEquals(headers.get("cache-control"), "no-store");
    } finally {
      checkRefusal = undefined;
    }
  });

  it("keeps serving after Postgres terminates an idle pooled connection", async () => {
    const token = await tokenFor("reader");
    assertEquals((await call("/reports", { token })).status, 200);
    const from = appLog.length;
    const dropped = "Postgres closed an idle database connection";
    const outcome = Promise.race([
      new Promise<string>((resolve) => {
        onAppLog = () => {
          if (appLog.slice(from).includes(dropped)) resolve("logged");
        };
      }),
      app.status.then(({ code }) => `exited with code ${code}`),
      new Promise<string>((resolve) =>
        AbortSignal.timeout(10_000).addEventListener(
          "abort",
          () => resolve("neither logged nor exited within 10s"),
        )
      ),
    ]);
    try {
      const terminated = await onDatabaseServer(
        "SELECT pg_terminate_backend(pid, 5000) AS gone FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
        [databaseName],
      );
      assert(
        terminated.length > 0 && terminated.every(({ gone }) => gone === true),
        `the API's pool held no idle connection to terminate: ${
          JSON.stringify(terminated)
        }`,
      );
      assertEquals(await outcome, "logged");
    } finally {
      onAppLog = undefined;
    }
    assertEquals((await call("/healthz")).status, 200);
    const { status, body } = await call("/reports", { token });
    assertEquals(status, 200, "the next query opens a new connection");
    assertEquals(body.organizationId, ACME);
    assert(idsOf(body).includes(acmeOther));
  });

  it("answers a server error as uncached JSON without logging report contents", async () => {
    const held = new HeldOrigin();
    await tenant.addClient({
      id: "unreachable-database-client",
      redirectUris: ["http://127.0.0.1/callback"],
      accessTokenFormat: "jwt",
      audience: held.origin,
    });
    const broken = new Deno.Command(Deno.execPath(), {
      args: ["run", "-P=serve", "main.ts"],
      cwd: import.meta.dirname,
      env: {
        UDIBO_ISSUER: tenant.issuer,
        API_URL: held.origin,
        DATABASE_URL: databaseNamed(`${databaseName}_missing`),
        DENO_SERVE_ADDRESS: "tcp:127.0.0.1:0",
        OTEL_DENO: "false",
      },
      stdout: "null",
      stderr: "piped",
    }).spawn();
    let logged = "";
    const confidentialTitle = `confidential-title-${crypto.randomUUID()}`;
    const confidentialBody = `confidential-body-${crypto.randomUUID()}`;
    const listening = listeningPort(broken, 30_000, (text) => logged += text);
    try {
      held.relayTo(await listening.port);
      const token = await tenant.issueAccessToken({
        clientId: "unreachable-database-client",
        userId: "analyst",
      });
      const response = await fetch(`${held.origin}/reports`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          title: confidentialTitle,
          body: confidentialBody,
        }),
      });
      assertEquals(response.status, 500);
      assertEquals(response.headers.get("cache-control"), "no-store");
      assertEquals(await response.json(), { error: "server_error" });
    } finally {
      await held.close();
      await stop(broken);
      await listening.echoed;
    }
    assertStringIncludes(logged, `${databaseName}_missing`);
    assert(
      !logged.includes(confidentialTitle),
      "logs must not contain the report title",
    );
    assert(
      !logged.includes(confidentialBody),
      "logs must not contain the report body",
    );
    assert(
      !logged.includes("Failed query:"),
      "logs must omit the SQL wrapper and its bound values",
    );
  });

  it("refuses an anonymous request to an unregistered path", async () => {
    const { status, headers } = await call("/unregistered");
    assertEquals(status, 401);
    assertEquals(headers.get("cache-control"), "no-store");
  });

  it("answers an unknown path with a JSON 404", async () => {
    const { status, body, headers } = await call("/nope", {
      token: await tokenFor("reader"),
    });
    assertEquals(status, 404);
    assertEquals(body, { error: "not_found" });
    assertEquals(headers.get("cache-control"), "no-store");
  });

  it("refuses a foreign Host and Origin, and answers its own Origin", async () => {
    const proxy = Deno.createHttpClient({ proxy: { url: api } });
    try {
      const throughProxy = { method: "GET", client: proxy };
      const foreign = await fetch(
        "http://attacker.example/reports",
        throughProxy,
      );
      assertEquals(foreign.status, 403);
      assertEquals(await foreign.json(), { error: "invalid_host" });
      const health = await fetch(
        "http://attacker.example/healthz",
        throughProxy,
      );
      assertEquals(
        health.status,
        200,
        "a load balancer probes /healthz by address, so it answers any Host",
      );
      assertEquals(await health.json(), { status: "ok" });
    } finally {
      proxy.close();
    }
    for (const origin of ["https://attacker.example", "null"]) {
      const { status, body } = await call("/reports", {
        headers: { origin },
      });
      assertEquals(status, 403);
      assertEquals(body, { error: "invalid_origin" });
    }
    const own = await call("/reports", {
      token: await tokenFor("reader"),
      headers: { origin: api },
    });
    assertEquals(own.status, 200);
  });

  it("signs in through deno task token and prints a token the API accepts", async () => {
    tenant.signInAs("analyst");
    const child = new Deno.Command(Deno.execPath(), {
      args: ["run", "-P=token", "token.ts", "acme"],
      cwd: import.meta.dirname,
      env: {
        UDIBO_ISSUER: tenant.issuer,
        UDIBO_CLIENT_ID: CLIENT_ID,
        API_URL: api,
        DENO_SERVE_ADDRESS: "tcp:127.0.0.1:0",
        OTEL_DENO: "false",
      },
      stdout: "piped",
      stderr: "inherit",
    }).spawn();
    const output = new Output(child.stdout);
    try {
      const [, authorizeUrl] = await output.until(/^ {2}(http\S+)$/m);
      assertEquals(
        new URL(authorizeUrl).searchParams.get("code_challenge_method"),
        "S256",
      );
      const authorized = await fetch(authorizeUrl, { redirect: "manual" });
      await authorized.body?.cancel();
      const callback = authorized.headers.get("location");
      assert(
        callback !== null && callback.startsWith("http://127.0.0.1:"),
        `the tenant should send the browser back to the loopback port, not to ${callback}`,
      );
      const landed = await fetch(callback);
      assertEquals(landed.status, 200, await landed.text());
      const [, token] = await output.until(/^export TOKEN=(\S+)$/m);
      const { status, body } = await call("/reports", { token });
      assertEquals(status, 200);
      assertEquals(body.organizationId, ACME);
      assertEquals((await child.status).code, 0);
    } finally {
      tenant.signInAs(null);
      await stop(child);
      await output.close();
    }
  });
});

describe("starting the API", () => {
  async function start(env: Record<string, string>): Promise<{
    code: number;
    stderr: string;
  }> {
    const { code, stderr } = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-P=serve", "main.ts"],
      cwd: import.meta.dirname,
      clearEnv: true,
      env: { ...hostEnvironment(), ...env },
      stdout: "null",
      stderr: "piped",
    }).output();
    return { code, stderr: new TextDecoder().decode(stderr) };
  }

  const reported = (stderr: string) =>
    stderr.split("\n").filter((line) => line.startsWith("Cannot start:"));

  it("names every missing setting in one line, with no stack trace", async () => {
    const { code, stderr } = await start({});
    assertEquals(code, 1);
    assertEquals(reported(stderr), [
      "Cannot start: missing UDIBO_ISSUER, API_URL, DATABASE_URL. See README.md. To try it without a Udibo Identity tenant, run deno task demo.",
    ]);
    assert(!/^\s+at /m.test(stderr), stderr);
  });

  it("refuses an issuer served over plain HTTP off loopback, and an API_URL with a path", async () => {
    const { code, stderr } = await start({
      UDIBO_ISSUER: "http://tenant.example.com",
      API_URL: "http://127.0.0.1:8011/reports",
      DATABASE_URL: "postgres://nobody@127.0.0.1:9/unused",
    });
    assertEquals(code, 1);
    const [line] = reported(stderr);
    assertStringIncludes(line, "UDIBO_ISSUER must be an HTTPS origin");
    assertStringIncludes(line, "API_URL must be an HTTPS origin");
  });
});

describe("deno task demo", () => {
  const databaseName = `api_service_demo_test_${
    crypto.randomUUID().slice(0, 8)
  }`;

  afterAll(async () => {
    await onDatabaseServer(
      `DROP DATABASE IF EXISTS "${databaseName}_demo" WITH (FORCE)`,
    );
  });

  const REFUSAL_DEADLINE_MS = 30_000;

  async function runDemoToExit(
    databaseUrl: string,
  ): Promise<{ code: number; stderr: string }> {
    const signal = AbortSignal.timeout(REFUSAL_DEADLINE_MS);
    const { code, stderr } = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-P=demo", "demo.ts", "--reset"],
      cwd: import.meta.dirname,
      clearEnv: true,
      env: {
        ...hostEnvironment(),
        DATABASE_URL: databaseUrl,
        DENO_SERVE_ADDRESS: "tcp:127.0.0.1:0",
        OTEL_DENO: "false",
      },
      stdin: "null",
      stdout: "null",
      stderr: "piped",
      signal,
    }).output();
    assertFalse(
      signal.aborted,
      `demo.ts --reset did not exit within ${REFUSAL_DEADLINE_MS} ms`,
    );
    return { code, stderr: new TextDecoder().decode(stderr) };
  }

  it("refuses a database name that cannot safely fit the demo suffix before connecting", async () => {
    for (const name of ["a".repeat(59), "界".repeat(20), ""]) {
      const { code, stderr } = await runDemoToExit(
        `postgres://nobody@127.0.0.1:9/${encodeURIComponent(name)}`,
      );
      assertEquals(code, 1);
      assertStringIncludes(
        stderr,
        "DATABASE_URL must name a database of 1 to 58 UTF-8 bytes",
      );
    }
  });

  it("exits nonzero without hanging when Postgres accepts the connection and never answers", async () => {
    const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const held: Deno.Conn[] = [];
    const accepting = (async () => {
      try {
        for await (const connection of listener) held.push(connection);
      } catch (error) {
        if (!(error instanceof Deno.errors.BadResource)) throw error;
      }
    })();
    try {
      const { code, stderr } = await runDemoToExit(
        `postgres://nobody@127.0.0.1:${listener.addr.port}/demo`,
      );
      assertEquals(code, 1);
      assertStringIncludes(stderr, "no Postgres answered at");
    } finally {
      listener.close();
      await accepting;
      for (const connection of held) connection.close();
    }
  });

  it("runs its task without telemetry export, whose flush at exit can hold the process open", async () => {
    const { tasks } = JSON.parse(
      await Deno.readTextFile(new URL("./deno.json", import.meta.url)),
    );
    assertMatch(tasks.demo.command, /^OTEL_DENO=false /);
  });

  it("answers every curl it prints with the status printed beside it", async () => {
    const child = new Deno.Command(Deno.execPath(), {
      args: ["run", "-P=demo", "demo.ts", "--reset"],
      cwd: import.meta.dirname,
      env: {
        DATABASE_URL: databaseNamed(databaseName),
        DENO_SERVE_ADDRESS: "tcp:127.0.0.1:0",
        OTEL_DENO: "false",
      },
      stdout: "piped",
      stderr: "inherit",
    }).spawn();
    const output = new Output(child.stdout);
    try {
      await output.until(/Press Ctrl-C to stop\./, 60_000);
      const tokens = new Map(
        [...output.text.matchAll(/^ {2}export (\w+)=(\S+)$/gm)].map((
          [, name, value],
        ) => [name, value]),
      );
      const curls = [
        ...output.text.matchAll(
          /^ {2}(\d{3}) {2}curl -i (?:-X (\w+) )?(\S+)(?: -H "Authorization: Bearer \$(\w+)")?(?: -H "Content-Type: application\/json" -d '([^']*)')? {2}# .+$/gm,
        ),
      ];
      assert(curls.length >= 9, output.text);
      const answered = [];
      for (const [line, status, method, url, variable, json] of curls) {
        const headers = new Headers();
        if (variable) {
          assert(tokens.has(variable), `${line} names an unset ${variable}`);
          headers.set("authorization", `Bearer ${tokens.get(variable)}`);
        }
        if (json) headers.set("content-type", "application/json");
        const response = await fetch(url, {
          method: method ?? "GET",
          headers,
          body: json,
        });
        await response.body?.cancel();
        answered.push({ line, expected: Number(status), got: response.status });
      }
      assertEquals(
        answered.filter(({ expected, got }) => expected !== got),
        [],
      );
    } finally {
      await stop(child);
      await output.close();
    }
  });
});
