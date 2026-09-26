/**
 * `deno task token [organization-slug]`: signs you in to your Udibo Identity
 * tenant in a browser and prints an access token for this API, so you can call
 * it with curl before you have a client of your own.
 *
 * It is a public client using PKCE. It waits for the sign-in on a loopback
 * port the operating system picks, which your tenant accepts for an
 * application whose redirect URI is registered as `http://127.0.0.1/callback`.
 * Name an organization slug to sign in to that organization; without one, a
 * person in exactly one organization gets that one.
 *
 * @module
 */

import { DirectClient } from "@udibo/oauth2/client";

import { Settings } from "./env.ts";

const settings = new Settings();
const issuer = settings.origin("UDIBO_ISSUER");
const clientId = settings.required("UDIBO_CLIENT_ID");
const apiUrl = settings.origin("API_URL", { exact: true });
settings.check();

const [organization] = Deno.args;
const SIGN_IN_WINDOW_MS = 5 * 60_000;

const returned = Promise.withResolvers<URL>();
let expectedState: string | undefined;

const server = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  (request) => {
    const url = new URL(request.url);
    const state = url.searchParams.get("state");
    if (url.pathname !== "/callback" || !state || state !== expectedState) {
      return new Response("Not found", { status: 404 });
    }
    returned.resolve(url);
    return new Response(
      "Sign-in received. Your terminal shows the result; you can close this tab.",
    );
  },
);

const client = new DirectClient({
  issuer,
  clientId,
  redirectUri: `http://127.0.0.1:${server.addr.port}/callback`,
  scope: "openid",
});
const timeout = setTimeout(
  () => returned.reject(new Error("no sign-in came back within 5 minutes")),
  SIGN_IN_WINDOW_MS,
);
try {
  const login = await client.login(
    organization ? { extraParams: { organization } } : {},
  );
  expectedState = login.state;
  console.log(
    `Open this address in your browser and sign in${
      organization ? ` to ${organization}` : ""
    }:\n\n  ${login.url}\n`,
  );
  const { tokens } = await client.handleAuthorizationCallback(
    await returned.promise,
  );
  const token = tokens.accessToken;
  console.log(
    [
      "Signed in. Your access token — treat it like a password:",
      "",
      `export TOKEN=${token}`,
      "",
      "Call the API with it:",
      `  curl -i ${apiUrl}/reports -H "Authorization: Bearer $TOKEN"`,
    ].join("\n"),
  );
} catch (error) {
  console.error(
    `Sign-in failed: ${error instanceof Error ? error.message : error}`,
  );
  Deno.exitCode = 1;
} finally {
  clearTimeout(timeout);
  await server.shutdown();
}
