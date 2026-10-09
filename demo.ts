/**
 * `deno task demo`: runs this API against a local stand-in for a Udibo Identity
 * tenant, with demo people, organizations and reports, and prints a curl for
 * each thing worth trying beside the status it answers. It needs only the
 * Postgres `compose.yaml` runs. Delete this file once you have a tenant.
 *
 * The stand-in is `createFakeTenant` from `@udibo/oauth2/testing`. The reports
 * live in a database of their own on `DATABASE_URL`'s server, named with a
 * `_demo` suffix, so the demo never touches your development data. Pass
 * `--reset` to start from an empty one.
 *
 * @module
 */

import { Client } from "pg";

import { getEnv } from "@udibo/juniper/utils/env";
import { createFakeTenant, type FakeTenant } from "@udibo/oauth2/testing";

import { migrateDatabase } from "./db/migrate.ts";
import { seedReports } from "./db/seed.ts";
import { REPORT_TYPE, REPORTS_READ, REPORTS_WRITE } from "./vocabulary.ts";

const CLIENT_ID = "reports-api-demo";
const ACME = { id: "org-acme", slug: "acme", name: "Acme Inc." };
const GLOBEX = { id: "org-globex", slug: "globex", name: "Globex" };
const IMPOSTOR = { id: "org-impostor", slug: ACME.id, name: "Impostor Ltd" };

type Handler = (request: Request) => Response | Promise<Response>;

const CONNECT_TIMEOUT_MS = 10_000;

function stop(reason: string): never {
  console.error(`Cannot start the demo: ${reason}`);
  Deno.exit(1);
}

async function onServer(
  base: URL,
  sql: string,
  values: string[] = [],
): Promise<{ rowCount: number | null }> {
  const maintenance = new URL(base);
  maintenance.pathname = "/postgres";
  const client = new Client({
    connectionString: maintenance.href,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  await client.connect().catch(() =>
    stop(
      `no Postgres answered at ${base.host}. Start it with docker compose up -d.`,
    )
  );
  try {
    return await client.query(sql, values);
  } finally {
    await client.end();
  }
}

async function demoDatabase(reset: boolean): Promise<string> {
  const configured = getEnv("DATABASE_URL");
  if (!configured) stop("missing DATABASE_URL. See README.md.");
  const url = new URL(configured);
  const baseName = decodeURIComponent(url.pathname.slice(1));
  const name = `${baseName}_demo`;
  if (!baseName || new TextEncoder().encode(name).length > 63) {
    stop(
      "DATABASE_URL must name a database of 1 to 58 UTF-8 bytes, leaving room for the isolated _demo database.",
    );
  }
  const quoted = `"${name.replaceAll('"', '""')}"`;
  if (reset) {
    await onServer(url, `DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`);
  }
  const existing = await onServer(
    url,
    "SELECT 1 FROM pg_database WHERE datname = $1",
    [name],
  );
  if (existing.rowCount === 0) {
    await onServer(url, `CREATE DATABASE ${quoted}`);
  }
  url.pathname = `/${encodeURIComponent(name)}`;
  await migrateDatabase(url.href);
  return url.href;
}

function listenForApi(): { url: string; answerWith(handler: Handler): void } {
  let handle: Handler = () => new Response(null, { status: 503 });
  let server: Deno.HttpServer<Deno.NetAddr>;
  try {
    server = Deno.serve(
      { hostname: "127.0.0.1", port: 8011, onListen() {} },
      (request) => handle(request),
    );
  } catch (error) {
    if (!(error instanceof Deno.errors.AddrInUse)) throw error;
    stop("its address is in use. Stop deno task serve and try again.");
  }
  const { hostname, port } = server.addr;
  const host = ["0.0.0.0", "::"].includes(hostname) ? "127.0.0.1" : hostname;
  return {
    url: `http://${host}:${port}`,
    answerWith: (handler) => {
      handle = handler;
    },
  };
}

const databaseUrl = await demoDatabase(Deno.args.includes("--reset"));
// Deno.serve applies DENO_SERVE_ADDRESS to its first listener only, so the API listens before the tenant.
const api = listenForApi();

const tenantServer = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  (request) => tenant.fetch(request),
);
const tenant: FakeTenant = await createFakeTenant({
  issuer: `http://127.0.0.1:${tenantServer.addr.port}`,
});
await tenant.addClient({
  id: CLIENT_ID,
  redirectUris: ["http://127.0.0.1/callback"],
  accessTokenFormat: "jwt",
  audience: api.url,
});
for (const organization of [ACME, GLOBEX, IMPOSTOR]) {
  tenant.addOrganization(organization);
}
const people = [
  {
    id: "analyst",
    organization: ACME,
    permissions: [REPORTS_READ, REPORTS_WRITE],
    story: `${ACME.name}: reads and adds its reports`,
  },
  {
    id: "member",
    organization: ACME,
    permissions: [],
    story: `${ACME.name}: holds no role, and one report is shared with them`,
  },
  {
    id: "outsider",
    organization: GLOBEX,
    permissions: [REPORTS_READ],
    story: `${GLOBEX.name}: reads ${GLOBEX.name}'s reports and never Acme's`,
  },
  {
    id: "impostor",
    organization: IMPOSTOR,
    permissions: [REPORTS_READ],
    story:
      `${IMPOSTOR.name}, whose slug is Acme's id: reads only its own reports`,
  },
];
for (const person of people) {
  await tenant.addUser({
    id: person.id,
    username: person.id,
    email: `${person.id}@example.com`,
  });
  tenant.addMember(person.organization.id, person.id, {
    permissions: person.permissions,
  });
}
tenant.registerResourceType(REPORT_TYPE);

Deno.env.set("UDIBO_ISSUER", tenant.issuer);
Deno.env.set("API_URL", api.url);
Deno.env.set("DATABASE_URL", databaseUrl);
const { app } = await import("./app.ts");
const { organizationReports } = await import("./data/reports.ts");
api.answerWith(app.fetch);

await seedReports(databaseUrl, ACME.id);
await seedReports(databaseUrl, GLOBEX.id, [{
  title: "Warehouse audit",
  body: "Two sites passed; one needs a follow-up visit.",
}]);
const [shared, unshared] = await organizationReports(ACME.id);
tenant.grant({
  resource: { type: REPORT_TYPE, id: shared.id },
  subject: { type: "user", id: "member" },
  permissions: [REPORTS_READ],
});

const variable = (id: string) => id.toUpperCase();
const tokens: string[] = [];
for (const person of people) {
  const token = await tenant.issueAccessToken({
    clientId: CLIENT_ID,
    userId: person.id,
  });
  tokens.push(`  export ${variable(person.id)}=${token}`);
}

const curl = (
  status: number,
  path: string,
  why: string,
  options: { as?: string; json?: unknown } = {},
) => {
  const parts = ["curl -i"];
  if (options.json !== undefined) parts.push("-X POST");
  parts.push(`${api.url}${path}`);
  if (options.as) {
    parts.push(`-H "Authorization: Bearer $${variable(options.as)}"`);
  }
  if (options.json !== undefined) {
    parts.push(
      `-H "Content-Type: application/json" -d '${
        JSON.stringify(options.json)
      }'`,
    );
  }
  return `  ${status}  ${parts.join(" ")}  # ${why}`;
};

console.log([
  `The reports API is running at ${api.url}, trusting a stand-in Udibo Identity tenant.`,
  "",
  "People:",
  ...people.map((person) => `  ${person.id.padEnd(9)} ${person.story}`),
  "",
  "Their access tokens, for bash or zsh. Each lasts an hour; restart the demo for new ones:",
  ...tokens,
  "",
  "Each request answers the status beside it:",
  curl(401, "/reports", "no token"),
  curl(200, "/reports", "Acme's reports", { as: "analyst" }),
  curl(201, "/reports", "a new Acme report", {
    as: "analyst",
    json: { title: "Weekly metrics", body: "Sign-ups are up." },
  }),
  curl(403, "/reports", "member holds no reports:read in Acme", {
    as: "member",
  }),
  curl(200, `/reports/${shared.id}`, "shared with member alone", {
    as: "member",
  }),
  curl(404, `/reports/${unshared.id}`, "not shared: the same as no report", {
    as: "member",
  }),
  curl(200, "/reports", "Globex's reports, none of Acme's", {
    as: "outsider",
  }),
  curl(404, `/reports/${shared.id}`, "Acme's report is not Globex's", {
    as: "outsider",
  }),
  curl(200, "/reports", "its own reports: an id is never a slug", {
    as: "impostor",
  }),
  "",
  `Start again from an empty database with deno task demo --reset. Press Ctrl-C to stop.`,
].join("\n"));
