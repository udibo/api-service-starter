import { describe, expect, it } from "vitest";

import {
  ConfigError,
  DEFAULT_PORT,
  readAccessTokenConfig,
  readConfig,
  readDatabaseUrl,
  readGrantReportConfig,
} from "./config.ts";

const COMPLETE = {
  UDIBO_ISSUER: "https://tenant.udibo.com",
  API_URL: "https://api.example.com",
  DATABASE_URL: "postgres://localhost/api_service",
};

describe("readConfig", () => {
  it("reads every documented value", () => {
    expect(readConfig({ ...COMPLETE, PORT: "9000" })).toEqual({
      issuer: "https://tenant.udibo.com",
      apiUrl: "https://api.example.com",
      apiHost: "api.example.com",
      databaseUrl: "postgres://localhost/api_service",
      port: 9000,
    });
  });

  it("listens on the default port when PORT is unset", () => {
    expect(readConfig(COMPLETE).port).toBe(DEFAULT_PORT);
  });

  it("names every missing value in one line", () => {
    expect(() => readConfig({})).toThrow(expect.objectContaining({ name: "ConfigError" }));
    expect(() => readConfig({})).toThrow(
      new ConfigError("Cannot start: missing UDIBO_ISSUER, API_URL, DATABASE_URL. See README.md."),
    );
    expect(() => readConfig({ ...COMPLETE, API_URL: "  " })).toThrow("missing API_URL.");
  });

  it("refuses an issuer served over plain HTTP off loopback, and an API_URL with a path", () => {
    expect(() =>
      readConfig({ ...COMPLETE, UDIBO_ISSUER: undefined, API_URL: "not an origin" }),
    ).toThrow("missing UDIBO_ISSUER; API_URL must be");
    let message = "";
    try {
      readConfig({
        ...COMPLETE,
        UDIBO_ISSUER: "http://tenant.example.com",
        API_URL: "http://127.0.0.1:8011/reports",
      });
    } catch (error) {
      message = error instanceof Error ? error.message : "";
    }
    expect(message).toMatch(/^Cannot start: .*\. See README\.md\.$/);
    expect(message).toContain("UDIBO_ISSUER must be an HTTPS origin");
    expect(message).toContain("API_URL must be an HTTPS origin");
    expect(message).toContain("with no path or trailing slash");
  });

  it.each([
    "http://localhost:8011",
    "http://127.0.0.1:8011",
    "http://[::1]:8011",
    "http://api.localhost:8011",
    "https://api.example.com",
  ])("accepts %s as API_URL", (apiUrl) => {
    expect(readConfig({ ...COMPLETE, API_URL: apiUrl }).apiUrl).toBe(apiUrl);
  });

  it.each([
    "https://api.example.com/",
    "https://api.example.com?x=1",
    "https://api.example.com#x",
    "https://user:pass@api.example.com",
    "ftp://localhost",
    "not a url",
  ])("refuses %s as API_URL, which a tenant compares character for character", (apiUrl) => {
    expect(() => readConfig({ ...COMPLETE, API_URL: apiUrl })).toThrow("API_URL must be");
  });

  it("accepts an issuer with a trailing slash, and uses its origin", () => {
    expect(readConfig({ ...COMPLETE, UDIBO_ISSUER: "https://tenant.udibo.com/" }).issuer).toBe(
      "https://tenant.udibo.com",
    );
  });

  it.each([
    "https://tenant.udibo.com/tenants/acme",
    "https://tenant.udibo.com?tenant=acme",
    "https://tenant.udibo.com#acme",
    "https://user:pass@tenant.udibo.com",
    "ftp://tenant.udibo.com",
  ])("refuses %s as UDIBO_ISSUER, which is an origin and nothing more", (issuer) => {
    expect(() => readConfig({ ...COMPLETE, UDIBO_ISSUER: issuer })).toThrow(
      new ConfigError(
        "Cannot start: UDIBO_ISSUER must be an HTTPS origin such as https://api.example.com (HTTP only on a loopback host). See README.md.",
      ),
    );
  });

  it.each(["0", "65536", "80a", "-1", "8.5"])("refuses PORT=%s", (port) => {
    expect(() => readConfig({ ...COMPLETE, PORT: port })).toThrow(
      "PORT must be a port number from 1 to 65535",
    );
  });

  it.each([
    ["1", 1],
    ["65535", 65_535],
    [" 8080 ", 8080],
  ])("accepts PORT=%j", (port, expected) => {
    expect(readConfig({ ...COMPLETE, PORT: port }).port).toBe(expected);
  });
});

describe("the commands' readers", () => {
  it("reads the database URL alone, and names it when missing", () => {
    expect(readDatabaseUrl(COMPLETE)).toBe(COMPLETE.DATABASE_URL);
    expect(() => readDatabaseUrl({})).toThrow("missing DATABASE_URL");
  });

  it("reads the access-token command's values", () => {
    expect(readAccessTokenConfig({ ...COMPLETE, UDIBO_CLIENT_ID: "public" })).toEqual({
      issuer: COMPLETE.UDIBO_ISSUER,
      clientId: "public",
      apiUrl: COMPLETE.API_URL,
    });
    expect(() =>
      readAccessTokenConfig({
        ...COMPLETE,
        API_URL: `${COMPLETE.API_URL}/`,
        UDIBO_CLIENT_ID: "public",
      }),
    ).toThrow("with no path or trailing slash");
    expect(() => readAccessTokenConfig({})).toThrow(
      "Cannot start: missing UDIBO_ISSUER, UDIBO_CLIENT_ID, API_URL. See README.md.",
    );
  });

  it("reads the grant-report command's values without the API's", () => {
    expect(
      readGrantReportConfig({
        UDIBO_ISSUER: COMPLETE.UDIBO_ISSUER,
        UDIBO_BOT_CLIENT_ID: "bot",
        UDIBO_BOT_CLIENT_SECRET: "secret",
      }),
    ).toEqual({ issuer: COMPLETE.UDIBO_ISSUER, botClientId: "bot", botClientSecret: "secret" });
    expect(() => readGrantReportConfig({})).toThrow(
      "Cannot start: missing UDIBO_ISSUER, UDIBO_BOT_CLIENT_ID, UDIBO_BOT_CLIENT_SECRET. See README.md.",
    );
  });
});
