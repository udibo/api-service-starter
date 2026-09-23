import { DirectClient } from "@udibo/oauth2/client";

import { requiredEnv, tenantIssuer } from "./env.ts";

const issuer = tenantIssuer();
const client = new DirectClient({
  issuer,
  clientId: requiredEnv("UDIBO_BOT_CLIENT_ID"),
  clientSecret: requiredEnv("UDIBO_BOT_CLIENT_SECRET"),
});
const resource = {
  type: requiredEnv("REPORT_RESOURCE_TYPE"),
  id: requiredEnv("REPORT_RESOURCE_ID"),
};

try {
  const { accessToken } = await client.getClientCredentialsToken({
    scope: "identity:organizations:read",
  });
  const response = await fetch(
    `${issuer}/api/resource-grants?${new URLSearchParams(resource)}`,
    {
      headers: { authorization: `Bearer ${accessToken}` },
      redirect: "error",
    },
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Grant report refused (${response.status}).`);
  }
  console.log(JSON.stringify(await response.json(), null, 2));
} catch {
  console.error(
    "Grant report failed. Check the tenant, resource, bot permission and scope.",
  );
  Deno.exitCode = 1;
}
