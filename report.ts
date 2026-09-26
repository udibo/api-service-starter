/**
 * `deno task report <report-id>`: prints, as JSON, who holds grants on one
 * report in your Udibo Identity tenant. It signs in as its own bot, with a
 * machine credential an administrator has assigned `resource_grants.read`, and
 * never with a person's token. It reads; it writes nothing.
 *
 * @module
 */

import { DirectClient } from "@udibo/oauth2/client";

import { Settings } from "./env.ts";
import { REPORT_TYPE } from "./vocabulary.ts";

const settings = new Settings();
const issuer = settings.origin("UDIBO_ISSUER");
const clientId = settings.required("UDIBO_BOT_CLIENT_ID");
const clientSecret = settings.required("UDIBO_BOT_CLIENT_SECRET");
settings.check();

const [reportId] = Deno.args;
if (!reportId) {
  console.error("Name the report to look up: deno task report <report-id>");
  Deno.exit(1);
}

const DIAGNOSES: Record<number, string> = {
  400:
    `Your tenant refused the question: register the resource type "${REPORT_TYPE}" in it, and check the report id.`,
  404:
    "The bot may not read grants yet: an administrator assigns its application resource_grants.read (see the README), and its token needs the identity:organizations:read scope.",
};

function fail(reason: string): never {
  console.error(`Grant report failed. ${reason}`);
  Deno.exit(1);
}

const client = new DirectClient({ issuer, clientId, clientSecret });
const accessToken = await client.getClientCredentialsToken({
  scope: "identity:organizations:read",
}).then(
  (tokens) => tokens.accessToken,
  () =>
    fail(
      "Your tenant did not issue the bot a token: check UDIBO_ISSUER, UDIBO_BOT_CLIENT_ID and UDIBO_BOT_CLIENT_SECRET, and that the application allows the client-credentials grant and the identity:organizations:read scope.",
    ),
);
const query = new URLSearchParams({ type: REPORT_TYPE, id: reportId });
const response = await fetch(`${issuer}/api/resource-grants?${query}`, {
  headers: { authorization: `Bearer ${accessToken}` },
  redirect: "error",
}).catch(() => fail("Your tenant could not be reached at UDIBO_ISSUER."));
if (!response.ok) {
  await response.body?.cancel();
  fail(
    DIAGNOSES[response.status] ?? `Your tenant answered ${response.status}.`,
  );
}
console.log(JSON.stringify(await response.json(), null, 2));
