/**
 * Reads settings from the environment for this API and its two commands.
 *
 * @module
 */

import { getEnv } from "@udibo/juniper/utils/env";

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

function isLoopback(url: URL): boolean {
  return LOOPBACK_HOSTS.includes(url.hostname) ||
    url.hostname.endsWith(".localhost");
}

/**
 * Collects every missing or invalid setting instead of stopping at the first,
 * so one failed start names all of them. Read each value, then call
 * {@linkcode Settings.check} before using any: a value read here is only
 * meaningful once `check` has returned.
 */
export class Settings {
  readonly #missing: string[] = [];
  readonly #invalid: string[] = [];

  /** The value of `name`, recorded as missing when it is unset or empty. */
  required(name: string): string {
    const value = getEnv(name);
    if (!value) this.#missing.push(name);
    return value ?? "";
  }

  /**
   * The origin `name` holds: HTTPS, or HTTP on a loopback host for
   * development, with no path, credentials, query or fragment. With `exact`,
   * the value must be written as the origin itself, with no trailing slash —
   * for a value a tenant compares character for character.
   */
  origin(name: string, options: { exact?: boolean } = {}): string {
    const value = this.required(name);
    if (!value) return "";
    let url: URL | undefined;
    try {
      url = new URL(value);
    } catch {
      url = undefined;
    }
    const valid = url !== undefined &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && isLoopback(url))) &&
      url.pathname === "/" && !url.username && !url.password &&
      !url.search && !url.hash &&
      (!options.exact || value === url.origin);
    if (!valid) {
      this.#invalid.push(
        `${name} must be an HTTPS origin such as https://api.example.com (HTTP only on a loopback host)${
          options.exact ? ", with no path or trailing slash" : ""
        }`,
      );
      return "";
    }
    return url!.origin;
  }

  /**
   * Stops the process with one line naming every problem found so far, or
   * returns when there is none.
   */
  check(): void {
    const problems = [...this.#invalid];
    if (this.#missing.length > 0) {
      problems.unshift(`missing ${this.#missing.join(", ")}`);
    }
    if (problems.length === 0) return;
    const demo = this.#missing.includes("UDIBO_ISSUER")
      ? " To try it without a Udibo Identity tenant, run deno task demo."
      : "";
    console.error(
      `Cannot start: ${problems.join("; ")}. See README.md.${demo}`,
    );
    Deno.exit(1);
  }
}
