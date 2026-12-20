/**
 * `pnpm access-token [organization-slug]`: signs you in to your Udibo Identity
 * tenant in a browser and prints an access token for this API, so you can call
 * it with curl before you have a client of your own.
 *
 * It is a public client using PKCE. It waits for the sign-in on a loopback
 * port the operating system picks, which your tenant accepts for an
 * application whose redirect URI is registered as `http://127.0.0.1/callback`.
 * Name an organization slug to sign in to that organization; without one, a
 * person in exactly one organization gets that one. The pending sign-in and
 * refresh token stay in this process's memory, since one process starts the
 * sign-in, receives the callback and exits.
 *
 * @module
 */

import { once } from "node:events";
import { createServer } from "node:http";

import {
  DirectClient,
  MemoryAuthRequestStorage,
  MemoryRefreshTokenStorage,
} from "@udibo/oauth2/client";

import { ConfigError, readAccessTokenConfig } from "../config.ts";
import type { Env } from "../config.ts";
import { PROCESS_OUTPUT } from "./io.ts";
import type { CommandOutput } from "./io.ts";

/** How long the command waits for the browser to come back. */
export const SIGN_IN_WINDOW_MS = 5 * 60_000;

/** Runs the command and returns its exit code. */
export async function runAccessToken(
  args: readonly string[],
  env: Env,
  output: CommandOutput = PROCESS_OUTPUT,
  signInWindowMs: number = SIGN_IN_WINDOW_MS,
): Promise<number> {
  let config;
  try {
    config = readAccessTokenConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    output.err(`${error.message}\n`);
    return 1;
  }
  const [organization] = args;
  const returned = Promise.withResolvers<URL | undefined>();
  let expectedState: string | undefined;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const state = url.searchParams.get("state");
    if (url.pathname !== "/callback" || !state || state !== expectedState) {
      response.writeHead(404).end("Not found");
      return;
    }
    returned.resolve(url);
    response.end("Sign-in received. Your terminal shows the result; you can close this tab.");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const timeout = setTimeout(() => returned.resolve(undefined), signInWindowMs);
  try {
    const client = new DirectClient({
      issuer: config.issuer,
      clientId: config.clientId,
      redirectUri: `http://127.0.0.1:${port}/callback`,
      scope: "openid",
      authRequestStorage: new MemoryAuthRequestStorage(),
      refreshTokenStorage: new MemoryRefreshTokenStorage(),
    });
    const login = await client.login(organization ? { extraParams: { organization } } : {});
    expectedState = login.state;
    output.out(
      `Open this address in your browser and sign in${organization ? ` to ${organization}` : ""}:\n\n  ${login.url}\n\n`,
    );
    const callback = await returned.promise;
    if (callback === undefined) throw new Error("no sign-in came back within 5 minutes");
    const { tokens } = await client.handleAuthorizationCallback(callback.searchParams);
    output.out(
      [
        "Signed in. Your access token; treat it like a password:",
        "",
        `export TOKEN=${tokens.accessToken.expose()}`,
        "",
        "Call the API with it:",
        `  curl -i ${config.apiUrl}/reports -H "Authorization: Bearer $TOKEN"`,
        "",
      ].join("\n"),
    );
    return 0;
  } catch (error) {
    output.err(`Sign-in failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    clearTimeout(timeout);
    server.closeAllConnections();
    server.close();
  }
}

if (import.meta.main) {
  process.exitCode = await runAccessToken(process.argv.slice(2), process.env);
}
