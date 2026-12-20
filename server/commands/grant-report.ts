/**
 * `pnpm grant-report <report-id>`: prints, as JSON, who holds grants on one
 * report in your Udibo Identity tenant. It signs in as its own bot, with a
 * machine credential an administrator has assigned `resource_grants.read`, and
 * never with a person's token. It reads; it writes nothing.
 *
 * @module
 */

import { DirectClient } from "@udibo/oauth2/client";

import { ConfigError, readGrantReportConfig } from "../config.ts";
import type { Env } from "../config.ts";
import { REPORT_TYPE } from "../vocabulary.ts";
import { PROCESS_OUTPUT } from "./io.ts";
import type { CommandOutput } from "./io.ts";

const DIAGNOSES: Readonly<Record<number, string>> = {
  400: `Your tenant refused the question: register the resource type "${REPORT_TYPE}" in it, and check the report id.`,
  404: "The bot may not read grants yet: an administrator assigns its application resource_grants.read (see the README), and its token needs the identity:organizations:read scope.",
};

const NOT_ISSUED =
  "Your tenant did not issue the bot a token: check UDIBO_ISSUER, UDIBO_BOT_CLIENT_ID and UDIBO_BOT_CLIENT_SECRET, and that the application allows the client-credentials grant and the identity:organizations:read scope.";

class ReportFailure extends Error {}

/**
 * Runs the command and returns its exit code. A failure prints nothing on
 * stdout and one reason on stderr, never the bot's secret or token.
 */
export async function runGrantReport(
  args: readonly string[],
  env: Env,
  output: CommandOutput = PROCESS_OUTPUT,
): Promise<number> {
  let config;
  try {
    config = readGrantReportConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    output.err(`${error.message}\n`);
    return 1;
  }
  const [reportId] = args;
  if (!reportId) {
    output.err("Name the report to look up: pnpm grant-report <report-id>\n");
    return 1;
  }
  try {
    const client = new DirectClient({
      issuer: config.issuer,
      clientId: config.botClientId,
      clientSecret: config.botClientSecret,
    });
    const accessToken = await client
      .getClientCredentialsToken({ scope: "identity:organizations:read" })
      .then(
        (tokens) => tokens.accessToken,
        () => {
          throw new ReportFailure(NOT_ISSUED);
        },
      );
    const query = new URLSearchParams({ type: REPORT_TYPE, id: reportId });
    const response = await fetch(`${config.issuer}/api/resource-grants?${query}`, {
      headers: { authorization: `Bearer ${accessToken.expose()}` },
      redirect: "error",
    }).catch(() => {
      throw new ReportFailure("Your tenant could not be reached at UDIBO_ISSUER.");
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ReportFailure(
        DIAGNOSES[response.status] ?? `Your tenant answered ${response.status}.`,
      );
    }
    output.out(`${JSON.stringify(await response.json(), null, 2)}\n`);
    return 0;
  } catch (error) {
    if (!(error instanceof ReportFailure)) throw error;
    output.err(`Grant report failed. ${error.message}\n`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await runGrantReport(process.argv.slice(2), process.env);
}
