import { getEnv } from "@udibo/juniper/utils/env";

export function requiredEnv(name: string): string {
  const value = getEnv(name);
  if (!value) throw new Error(`${name} is required. See README.md.`);
  return value;
}

export function httpUrl(name: string): URL {
  const url = new URL(requiredEnv(name));
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.hostname.endsWith(".localhost");
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username || url.password || url.search || url.hash
  ) {
    throw new Error(
      `${name} must be an HTTPS URL (HTTP loopback for development).`,
    );
  }
  return url;
}

export function tenantIssuer(): string {
  const issuer = httpUrl("UDIBO_ISSUER");
  if (issuer.pathname !== "/") {
    throw new Error("UDIBO_ISSUER must be an origin.");
  }
  return issuer.origin;
}
