/**
 * The server entry `pnpm start` runs: checks the configuration, connects to
 * Postgres, and serves the API on `PORT` until it is stopped.
 *
 * @module
 */

import { serve } from "@hono/node-server";

import { createServerApp } from "./app.ts";
import { ConfigError, readConfig } from "./config.ts";
import type { Config } from "./config.ts";
import { connect } from "./db/client.ts";
import { requestTimeoutServerOptions } from "./request-timeout.ts";

let config: Config;
try {
  config = readConfig(process.env);
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
}

const db = connect(config.databaseUrl);
const server = serve(
  {
    fetch: createServerApp(config, db).fetch,
    port: config.port,
    serverOptions: requestTimeoutServerOptions(),
  },
  (info) => {
    process.stdout.write(`Listening on http://localhost:${info.port}/\n`);
  },
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close(() => void db.$client.end());
    if ("closeAllConnections" in server) server.closeAllConnections();
  });
}
