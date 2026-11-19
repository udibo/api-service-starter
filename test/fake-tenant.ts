/**
 * A stand-in Udibo Identity tenant (`createFakeTenant` from
 * `@udibo/oauth2/testing`) served on a loopback port, so the API fetches its
 * signing keys and asks `/api/check` over a real socket. `refuseCheck` makes
 * `/api/check` answer a bare status instead, as a tenant that is down or that
 * no longer accepts the caller's token does.
 *
 * @module
 */

import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import { serve } from "@hono/node-server";

import { createFakeTenant } from "@udibo/oauth2/testing";
import type { FakeTenant } from "@udibo/oauth2/testing";

/** A served stand-in tenant. */
export interface ServedTenant {
  tenant: FakeTenant;
  issuer: string;
  /** Makes `/api/check` answer `status` with no body and `headers`, or the tenant's own answer again for `undefined`. */
  refuseCheck(status: number | undefined, headers?: HeadersInit): void;
  close(): Promise<void>;
}

/** Serves a fresh stand-in tenant on `127.0.0.1`. Close it in `afterAll`. */
export async function serveFakeTenant(): Promise<ServedTenant> {
  let checkRefusal: { status: number; headers?: HeadersInit } | undefined;
  let tenant: FakeTenant | undefined;
  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      checkRefusal !== undefined && new URL(request.url).pathname.startsWith("/api/check")
        ? new Response(null, checkRefusal)
        : (tenant?.fetch(request) ?? new Response(null, { status: 503 })),
  }) as Server;
  await once(server, "listening");
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  tenant = await createFakeTenant({ issuer });
  return {
    tenant,
    issuer,
    refuseCheck(status, headers) {
      checkRefusal = status === undefined ? undefined : { status, ...(headers ? { headers } : {}) };
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
