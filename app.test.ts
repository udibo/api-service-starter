/**
 * This API's own tests, run with `deno task test` against a fake tenant
 * from `@udibo/oauth2/testing`. They start the API as a subprocess configured
 * the way the README configures it and call it with tokens the fake tenant
 * mints. The reporting command calls the tenant's resource-grants API, which
 * the fake does not model; test it against a real tenant.
 *
 * @module
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { afterAll, beforeAll, describe, it } from "@std/testing/bdd";

import { createFakeTenant, type FakeTenant } from "@udibo/oauth2/testing";

const CLIENT_ID = "reports-client";
const ORGANIZATION_ID = "org-reports";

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
): { port: Promise<number>; echoed: Promise<void> } {
  const { promise: port, resolve, reject } = Promise.withResolvers<number>();
  AbortSignal.timeout(timeoutMs).addEventListener("abort", () =>
    reject(
      new Error(`the app did not print Listening on within ${timeoutMs}ms`),
    ));
  const [echo, scan] = child.stderr.tee();
  const echoed = echo.pipeTo(Deno.stderr.writable, { preventClose: true });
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

describe("the reports API", () => {
  let tenant: FakeTenant;
  let tenantServer: Deno.HttpServer<Deno.NetAddr>;
  let app: Deno.ChildProcess;
  let appStderr: Promise<void>;
  let heldOrigin: HeldOrigin;
  let resource: string;

  async function setUp(): Promise<void> {
    tenantServer = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      (request) => tenant.fetch(request),
    );
    tenant = await createFakeTenant({
      issuer: `http://127.0.0.1:${tenantServer.addr.port}`,
    });
    heldOrigin = new HeldOrigin();
    resource = `${heldOrigin.origin}/reports`;
    await tenant.addClient({
      id: CLIENT_ID,
      redirectUris: ["http://127.0.0.1/callback"],
      accessTokenFormat: "jwt",
      audience: resource,
    });
    await tenant.addClient({
      id: "another-api",
      redirectUris: ["http://127.0.0.1/callback"],
      accessTokenFormat: "jwt",
      audience: "http://127.0.0.1/another-api",
    });
    for (const id of ["analyst", "member", "outsider", "impostor"]) {
      await tenant.addUser({ id, username: id });
    }
    tenant.addOrganization({ id: ORGANIZATION_ID, slug: "reports" });
    tenant.addOrganization({ id: "org-other", slug: "other" });
    tenant.addOrganization({ id: "org-lookalike", slug: ORGANIZATION_ID });
    tenant.addMember(ORGANIZATION_ID, "analyst", {
      permissions: ["reports:read"],
    });
    tenant.addMember(ORGANIZATION_ID, "member");
    tenant.addMember("org-other", "outsider", {
      permissions: ["reports:read"],
    });
    tenant.addMember("org-lookalike", "impostor", {
      permissions: ["reports:read"],
    });

    app = new Deno.Command(Deno.execPath(), {
      args: ["run", "-P=serve", "main.ts"],
      cwd: import.meta.dirname,
      env: {
        UDIBO_ISSUER: tenant.issuer,
        API_RESOURCE_URL: resource,
        API_ORGANIZATION_ID: ORGANIZATION_ID,
        DENO_SERVE_ADDRESS: "tcp:127.0.0.1:0",
      },
      stdout: "null",
      stderr: "piped",
    }).spawn();
    const listening = listeningPort(app, 10_000);
    appStderr = listening.echoed;
    heldOrigin.relayTo(await listening.port);
  }

  async function tearDown(): Promise<void> {
    await heldOrigin?.close();
    if (app) await stop(app);
    await appStderr;
    await tenantServer?.shutdown();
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

  async function reports(
    token?: string,
    method = "GET",
  ): Promise<
    { status: number; body: Record<string, unknown>; challenge: string }
  > {
    const response = await fetch(resource, {
      method,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text ? JSON.parse(text) : {},
      challenge: response.headers.get("www-authenticate") ?? "",
    };
  }

  it("refuses a caller with no token", async () => {
    const { status, challenge } = await reports();
    assertEquals(status, 401);
    assertStringIncludes(challenge, "Bearer");
  });

  it("answers the configured organization's reports to a member holding reports:read", async () => {
    const { status, body } = await reports(await tokenFor("analyst"));
    assertEquals(status, 200);
    assertEquals(body.organizationId, ORGANIZATION_ID);
    assertEquals(
      (body.reports as { id: string }[]).map((report) => report.id),
      ["quarterly"],
    );
  });

  it("refuses a member without reports:read", async () => {
    assertEquals((await reports(await tokenFor("member"))).status, 403);
  });

  it("refuses reports:read held in another organization", async () => {
    assertEquals((await reports(await tokenFor("outsider"))).status, 403);
  });

  it("refuses an organization whose slug spells the configured id", async () => {
    assertEquals((await reports(await tokenFor("impostor"))).status, 403);
  });

  it("refuses a token without the openid scope", async () => {
    const token = await tokenFor("analyst", { scope: "profile" });
    assertEquals((await reports(token)).status, 403);
  });

  it("refuses a token issued for another audience", async () => {
    const token = await tokenFor("analyst", { clientId: "another-api" });
    assertEquals((await reports(token)).status, 401);
  });

  it("answers only reads", async () => {
    const { status } = await reports(await tokenFor("analyst"), "POST");
    assertEquals(status, 405);
  });
});
