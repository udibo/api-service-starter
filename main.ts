import { Hono } from "hono";

import { HonoResourceServer } from "@udibo/oauth2/hono/resource-server";
import { InsufficientPermissionsError } from "@udibo/oauth2/server";
import { JwksTokenReader } from "@udibo/oauth2/server/resource";

import {
  API_HOST,
  API_ORGANIZATION_ID,
  API_ORIGIN,
  API_RESOURCE_URL,
  UDIBO_ISSUER,
} from "./config.ts";

const clockSkewSeconds = 0;
const tokenService = new JwksTokenReader({
  issuer: UDIBO_ISSUER,
  audience: API_RESOURCE_URL,
  clockSkewSeconds,
  getClient: (claims) => ({ id: claims.client_id! }),
});
const resourceServer = new HonoResourceServer({
  clockSkewSeconds,
  resolve: () => ({ services: { tokenService } }),
});
const app = new Hono();

app.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  if (c.req.header("host") !== API_HOST) {
    return c.json({ error: "invalid_host" }, 403);
  }
  const origin = c.req.header("origin");
  if (origin !== undefined && origin !== API_ORIGIN) {
    return c.json({ error: "invalid_origin" }, 403);
  }
  await next();
  c.header("Cache-Control", "no-store");
});

app.get("/", (c) => c.json({ service: "organization-reports" }));
app.use("/reports", resourceServer.protect("openid"));
app.use("/reports", resourceServer.require({ permission: "reports:read" }));
app.use("/reports", async (c, next) => {
  const { authorization } = resourceServer.getContext(c);
  if (authorization.organization?.id !== API_ORGANIZATION_ID) {
    return resourceServer.handleAuthError(
      new InsufficientPermissionsError("Requires the configured organization"),
    );
  }
  await next();
});
app.get("/reports", (c) =>
  c.json({
    organizationId: API_ORGANIZATION_ID,
    reports: [{
      id: "quarterly",
      title: "Quarterly activity",
      completedProjects: 3,
    }],
  }));
app.all("/reports", (c) => {
  c.header("Allow", "GET");
  return c.json({ error: "method_not_allowed" }, 405);
});

Deno.serve(app.fetch);
