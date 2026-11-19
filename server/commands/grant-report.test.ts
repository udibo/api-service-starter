import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { serveFakeTenant } from "../../test/fake-tenant.ts";
import type { ServedTenant } from "../../test/fake-tenant.ts";
import { REPORT_TYPE, REPORTS_READ } from "../vocabulary.ts";
import { runGrantReport } from "./grant-report.ts";

const SECRET = "bot-secret-value-that-must-never-print";
let served: ServedTenant;

beforeAll(async () => {
  served = await serveFakeTenant();
  const { tenant } = served;
  for (const [id, machinePermissions] of [
    ["assigned-bot", ["resource_grants.read"] as const],
    ["unassigned-bot", [] as const],
  ] as const) {
    await tenant.addClient({
      id,
      secret: SECRET,
      grants: ["client_credentials"],
      scopes: ["identity:organizations:read"],
      machinePermissions: [...machinePermissions],
    });
  }
  await tenant.addUser({ id: "member", username: "member" });
  tenant.addOrganization({ id: "org-acme", slug: "acme" });
  tenant.addMember("org-acme", "member");
  tenant.registerResourceType(REPORT_TYPE);
  tenant.grant({
    resource: { type: REPORT_TYPE, id: "report-1" },
    subject: { type: "user", id: "member" },
    permissions: [REPORTS_READ],
  });
});

afterAll(async () => {
  await served?.close();
});

async function report(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runGrantReport(
    args,
    {
      UDIBO_ISSUER: served.issuer,
      UDIBO_BOT_CLIENT_ID: "assigned-bot",
      UDIBO_BOT_CLIENT_SECRET: SECRET,
      ...env,
    },
    { out: (text) => (stdout += text), err: (text) => (stderr += text) },
  );
  expect(`${stdout}${stderr}`, "the bot's secret is never printed").not.toContain(SECRET);
  return { code, stdout, stderr };
}

describe("pnpm grant-report", () => {
  it("prints the grants on the named report as JSON", async () => {
    const { code, stdout, stderr } = await report(["report-1"]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const printed = JSON.parse(stdout) as {
      resource: unknown;
      grants: { subjectType: string; subjectId: string }[];
    };
    expect(printed.resource).toEqual({ type: REPORT_TYPE, id: "report-1" });
    expect(
      printed.grants.map(({ subjectType, subjectId }) => ({ subjectType, subjectId })),
    ).toEqual([{ subjectType: "user", subjectId: "member" }]);
  });

  it("prints an empty list for a report nobody holds a grant on", async () => {
    const { code, stdout } = await report(["unshared"]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      resource: { type: REPORT_TYPE, id: "unshared" },
      grants: [],
    });
  });

  it("explains a bot that has not been assigned resource_grants.read, printing nothing on stdout", async () => {
    const { code, stdout, stderr } = await report(["report-1"], {
      UDIBO_BOT_CLIENT_ID: "unassigned-bot",
    });
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("Grant report failed.");
    expect(stderr).toContain("resource_grants.read");
  });

  it("explains credentials the tenant did not accept", async () => {
    const { code, stdout, stderr } = await report(["report-1"], {
      UDIBO_BOT_CLIENT_SECRET: "wrong",
    });
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("did not issue the bot a token");
  });

  it("explains a tenant that cannot be reached for the grants once it issued the token", async () => {
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input instanceof Request ? input.url : input).includes("/api/resource-grants")
        ? Promise.reject(new TypeError("fetch failed"))
        : realFetch(input, init),
    );
    try {
      const { code, stdout, stderr } = await report(["report-1"]);
      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toBe(
        "Grant report failed. Your tenant could not be reached at UDIBO_ISSUER.\n",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses a redirect from the grants endpoint rather than send its token on", async () => {
    const reached: string[] = [];
    const elsewhere = createServer((request, response) => {
      reached.push(`${request.method} ${request.url} ${request.headers.authorization ?? ""}`);
      response.setHeader("content-type", "application/json");
      response.end('{"resource":null,"grants":[]}');
    });
    const redirecting = createServer((_request, response) => {
      const { port } = elsewhere.address() as AddressInfo;
      response.writeHead(302, { location: `http://127.0.0.1:${port}/captured` }).end();
    });
    for (const server of [elsewhere, redirecting]) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
    }
    const realFetch = globalThis.fetch;
    const { port } = redirecting.address() as AddressInfo;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input instanceof Request ? input.url : input).includes("/api/resource-grants")
        ? realFetch(`http://127.0.0.1:${port}/api/resource-grants`, init)
        : realFetch(input, init),
    );
    try {
      const { code, stdout } = await report(["report-1"]);
      expect(reached, "a redirect target is not the tenant the bot signed in to").toEqual([]);
      expect(code).toBe(1);
      expect(stdout).toBe("");
    } finally {
      vi.unstubAllGlobals();
      for (const server of [elsewhere, redirecting]) {
        server.closeAllConnections();
        server.close();
      }
    }
  });

  it.each([null, new ReadableStream()])(
    "explains a 400 even when it carries no body",
    async (body) => {
      const realFetch = globalThis.fetch;
      using _fetcher = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation((input, init) =>
          String(input instanceof Request ? input.url : input).includes("/api/resource-grants")
            ? Promise.resolve(new Response(body, { status: 400 }))
            : realFetch(input, init),
        );
      const { code, stdout, stderr } = await report(["report-1"]);
      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toBe(
        `Grant report failed. Your tenant refused the question: register the resource type "${REPORT_TYPE}" in it, and check the report id.\n`,
      );
    },
  );

  it("propagates malformed grant JSON", async () => {
    const realFetch = globalThis.fetch;
    using _fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        String(input instanceof Request ? input.url : input).includes("/api/resource-grants")
          ? Promise.resolve(new Response("{"))
          : realFetch(input, init),
      );
    await expect(report(["report-1"])).rejects.toThrow(SyntaxError);
  });

  it("names the status when the tenant answers something it has no diagnosis for", async () => {
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input instanceof Request ? input.url : input).includes("/api/resource-grants")
        ? Promise.resolve(new Response("boom", { status: 503 }))
        : realFetch(input, init),
    );
    try {
      const { code, stderr } = await report(["report-1"]);
      expect(code).toBe(1);
      expect(stderr).toBe("Grant report failed. Your tenant answered 503.\n");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("asks for a report id, and names every missing value", async () => {
    const noId = await report([]);
    expect(noId.code).toBe(1);
    expect(noId.stderr).toContain("pnpm grant-report <report-id>");
    let stderr = "";
    expect(
      await runGrantReport(["report-1"], {}, { out: () => undefined, err: (t) => (stderr += t) }),
    ).toBe(1);
    expect(stderr).toBe(
      "Cannot start: missing UDIBO_ISSUER, UDIBO_BOT_CLIENT_ID, UDIBO_BOT_CLIENT_SECRET. See README.md.\n",
    );
  });
});
