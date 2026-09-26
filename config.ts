import { Settings } from "./env.ts";

const settings = new Settings();
const issuer = settings.origin("UDIBO_ISSUER");
const api = settings.origin("API_URL", { exact: true });
const databaseUrl = settings.required("DATABASE_URL");
settings.check();

/** Your Udibo Identity tenant's origin: the only issuer whose tokens are accepted. */
export const UDIBO_ISSUER: string = issuer;

/**
 * This API's origin. It is the audience every accepted token must carry, and
 * the only Host and Origin the API answers.
 */
export const API_URL: string = api;
export const API_HOST: string = new URL(api).host;

/**
 * The Postgres database the API keeps reports in. `compose.yaml` runs one
 * locally; apply the schema with `deno task db:migrate` before first start.
 */
export const DATABASE_URL: string = databaseUrl;
