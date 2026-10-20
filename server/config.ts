/**
 * Everything this API and its two commands read from the environment, checked
 * before anything listens or connects. A failed check names every missing or
 * invalid value in one line, so one failed start is enough to fix them all.
 * The README says where each value comes from.
 *
 * @module
 */

/** The environment a reader checks: `process.env`, or a test's own record. */
export type Env = Readonly<Record<string, string | undefined>>;

/** The port `pnpm start` listens on when `PORT` is unset. */
export const DEFAULT_PORT = 8011;

/**
 * Thrown by every reader here with a one-line message naming each problem,
 * meant to be printed as it is: it carries no secret and no stack worth
 * showing.
 */
export class ConfigError extends Error {
  override name = "ConfigError";
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isLoopback(url: URL): boolean {
  return LOOPBACK_HOSTS.has(url.hostname) || url.hostname.endsWith(".localhost");
}

class Settings {
  readonly #env: Env;
  readonly #missing: string[] = [];
  readonly #invalid: string[] = [];

  constructor(env: Env) {
    this.#env = env;
  }

  required(name: string): string {
    const value = this.#env[name]?.trim();
    if (!value) this.#missing.push(name);
    return value ?? "";
  }

  origin(name: string, options: { exact?: boolean } = {}): string {
    const value = this.required(name);
    if (!value) return "";
    const url = URL.parse(value);
    const valid =
      url !== null &&
      (url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url))) &&
      url.pathname === "/" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (!options.exact || value === url.origin);
    if (!valid || url === null) {
      this.#invalid.push(
        `${name} must be an HTTPS origin such as https://api.example.com (HTTP only on a loopback host)${
          options.exact ? ", with no path or trailing slash" : ""
        }`,
      );
      return "";
    }
    return url.origin;
  }

  port(name: string, fallback: number): number {
    const value = this.#env[name]?.trim();
    if (!value) return fallback;
    const parsed = Number(value);
    if (!/^\d+$/.test(value) || parsed < 1 || parsed > 65_535) {
      this.#invalid.push(`${name} must be a port number from 1 to 65535`);
      return fallback;
    }
    return parsed;
  }

  check(): void {
    const problems = [...this.#invalid];
    if (this.#missing.length > 0) problems.unshift(`missing ${this.#missing.join(", ")}`);
    if (problems.length > 0) {
      throw new ConfigError(`Cannot start: ${problems.join("; ")}. See README.md.`);
    }
  }
}

/** The API's configuration, read by {@linkcode readConfig}. */
export interface Config {
  /** `UDIBO_ISSUER`: your tenant's origin, the only issuer whose tokens are accepted. */
  issuer: string;
  /** `API_URL`: this API's origin, the audience every token must carry and the only `Origin` it answers. */
  apiUrl: string;
  /** The host of `API_URL`: the only `Host` the API answers, `/healthz` aside. */
  apiHost: string;
  /** `DATABASE_URL`: the Postgres the reports live in. */
  databaseUrl: string;
  /** `PORT`: where `pnpm start` listens. */
  port: number;
}

/**
 * Reads the API's configuration from `env`.
 *
 * @throws ConfigError naming every missing or invalid value
 */
export function readConfig(env: Env): Config {
  const settings = new Settings(env);
  const issuer = settings.origin("UDIBO_ISSUER");
  const apiUrl = settings.origin("API_URL", { exact: true });
  const databaseUrl = settings.required("DATABASE_URL");
  const port = settings.port("PORT", DEFAULT_PORT);
  settings.check();
  return { issuer, apiUrl, apiHost: new URL(apiUrl).host, databaseUrl, port };
}

/**
 * Reads the one value the database scripts need.
 *
 * @throws ConfigError when `DATABASE_URL` is missing
 */
export function readDatabaseUrl(env: Env): string {
  const settings = new Settings(env);
  const databaseUrl = settings.required("DATABASE_URL");
  settings.check();
  return databaseUrl;
}

/** What `pnpm access-token` needs: the public application it signs you in through. */
export interface AccessTokenConfig {
  issuer: string;
  /** `UDIBO_CLIENT_ID`: the public application's client id. */
  clientId: string;
  apiUrl: string;
}

/**
 * Reads the `access-token` command's configuration from `env`.
 *
 * @throws ConfigError naming every missing or invalid value
 */
export function readAccessTokenConfig(env: Env): AccessTokenConfig {
  const settings = new Settings(env);
  const issuer = settings.origin("UDIBO_ISSUER");
  const clientId = settings.required("UDIBO_CLIENT_ID");
  const apiUrl = settings.origin("API_URL", { exact: true });
  settings.check();
  return { issuer, clientId, apiUrl };
}

/** What `pnpm grant-report` needs: the reporting bot's own machine credential. */
export interface GrantReportConfig {
  issuer: string;
  /** `UDIBO_BOT_CLIENT_ID`: the bot application's client id. */
  botClientId: string;
  /** `UDIBO_BOT_CLIENT_SECRET`: its secret, never printed. */
  botClientSecret: string;
}

/**
 * Reads the `grant-report` command's configuration from `env`.
 *
 * @throws ConfigError naming every missing or invalid value
 */
export function readGrantReportConfig(env: Env): GrantReportConfig {
  const settings = new Settings(env);
  const issuer = settings.origin("UDIBO_ISSUER");
  const botClientId = settings.required("UDIBO_BOT_CLIENT_ID");
  const botClientSecret = settings.required("UDIBO_BOT_CLIENT_SECRET");
  settings.check();
  return { issuer, botClientId, botClientSecret };
}
