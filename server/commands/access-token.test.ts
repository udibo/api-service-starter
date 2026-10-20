import { setTimeout as delay } from "node:timers/promises";

import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { serveFakeTenant } from "../../test/fake-tenant.ts";
import type { ServedTenant } from "../../test/fake-tenant.ts";
import { createServerApp } from "../app.ts";
import { readConfig } from "../config.ts";
import { connect } from "../db/client.ts";
import { REPORTS_READ } from "../vocabulary.ts";
import { runAccessToken } from "./access-token.ts";
import type { CommandOutput } from "./io.ts";

const API_URL = "http://api.localhost";
const CLIENT_ID = "access-token-client";
const db = connect(inject("templateDatabaseUrl"));
let served: ServedTenant;

beforeAll(async () => {
  served = await serveFakeTenant();
  await served.tenant.addClient({
    id: CLIENT_ID,
    redirectUris: ["http://127.0.0.1/callback"],
    accessTokenFormat: "jwt",
    audience: API_URL,
  });
  await served.tenant.addUser({ id: "analyst", username: "analyst" });
  served.tenant.addOrganization({ id: "org-acme", slug: "acme" });
  served.tenant.addOrganization({ id: "org-globex", slug: "globex" });
  served.tenant.addMember("org-acme", "analyst", { permissions: [REPORTS_READ] });
  served.tenant.addMember("org-globex", "analyst");
});

afterAll(async () => {
  await served?.close();
  await db.$client.end();
});

function capture(): { printed: () => string; errors: () => string; output: CommandOutput } {
  let out = "";
  let err = "";
  return {
    printed: () => out,
    errors: () => err,
    output: { out: (text) => (out += text), err: (text) => (err += text) },
  };
}

async function until(read: () => string, pattern: RegExp): Promise<RegExpMatchArray> {
  for (let tries = 0; tries < 200; tries++) {
    const match = read().match(pattern);
    if (match) return match;
    await delay(10);
  }
  throw new Error(`no ${pattern} in:\n${read()}`);
}

const env = () => ({ UDIBO_ISSUER: served.issuer, UDIBO_CLIENT_ID: CLIENT_ID, API_URL });

describe("pnpm access-token", () => {
  it("signs in through the browser and prints a token the API accepts, for the organization named", async () => {
    served.tenant.signInAs("analyst");
    const { printed, errors, output } = capture();
    const exit = runAccessToken(["acme"], env(), output);
    try {
      const [, authorizeUrl = ""] = await until(printed, /^ {2}(http\S+)$/m);
      const authorize = new URL(authorizeUrl);
      expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
      expect(authorize.searchParams.get("organization")).toBe("acme");
      expect(authorize.searchParams.get("scope")).toBe("openid");
      const stray = await fetch(
        `${authorize.searchParams.get("redirect_uri")}?state=forged&code=x`,
      );
      await stray.body?.cancel();
      expect(stray.status, "a callback that does not carry the request's state is not ours").toBe(
        404,
      );
      const elsewhere = new URL(authorize.searchParams.get("redirect_uri") ?? "");
      elsewhere.pathname = "/elsewhere";
      elsewhere.searchParams.set("state", authorize.searchParams.get("state") ?? "");
      const offPath = await fetch(elsewhere);
      await offPath.body?.cancel();
      expect(offPath.status, "only /callback takes the sign-in, even with its state").toBe(404);
      const authorized = await fetch(authorizeUrl, { redirect: "manual" });
      await authorized.body?.cancel();
      const callback = authorized.headers.get("location") ?? "";
      expect(callback.startsWith("http://127.0.0.1:"), callback).toBe(true);
      const landed = await fetch(callback);
      expect(landed.status).toBe(200);
      expect(await landed.text()).toContain("Sign-in received");
      expect(await exit).toBe(0);
    } finally {
      served.tenant.signInAs(null);
    }
    expect(errors()).toBe("");
    const [, token = ""] = await until(printed, /^export TOKEN=(\S+)$/m);
    expect(printed()).toContain(`curl -i ${API_URL}/reports -H "Authorization: Bearer $TOKEN"`);
    const app = createServerApp(
      readConfig({ UDIBO_ISSUER: served.issuer, API_URL, DATABASE_URL: "postgres://unused" }),
      db,
      { request: () => undefined, error: () => undefined },
    );
    const response = await app.request(`${API_URL}/reports`, {
      headers: { host: "api.localhost", authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { organizationId: string }).organizationId).toBe("org-acme");
  });

  it("gives up when no sign-in comes back in time, and says so", async () => {
    const { printed, errors, output } = capture();
    expect(await runAccessToken([], env(), output, 50)).toBe(1);
    expect(printed()).toContain("Open this address in your browser and sign in:");
    expect(errors()).toBe("Sign-in failed: no sign-in came back within 5 minutes\n");
  });

  it("names every missing value before it listens", async () => {
    const { printed, errors, output } = capture();
    expect(await runAccessToken([], {}, output)).toBe(1);
    expect(printed()).toBe("");
    expect(errors()).toBe(
      "Cannot start: missing UDIBO_ISSUER, UDIBO_CLIENT_ID, API_URL. See README.md.\n",
    );
  });
});
