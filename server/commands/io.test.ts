import { describe, expect, it, vi } from "vitest";

import { runMigrate } from "../db/migrate.ts";
import { runSeed } from "../db/seed.ts";
import { runAccessToken } from "./access-token.ts";
import { runGrantReport } from "./grant-report.ts";
import { PROCESS_OUTPUT } from "./io.ts";

describe("command I/O", () => {
  it("writes the supplied text to its own stream", () => {
    using out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    using err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    PROCESS_OUTPUT.out("result\n");
    PROCESS_OUTPUT.err("warning\n");
    expect(out.mock.calls).toEqual([["result\n"]]);
    expect(err.mock.calls).toEqual([["warning\n"]]);
  });

  it("lets a failure reading the environment reach the caller", async () => {
    const failure = new Error("environment unavailable");
    const env = {
      get DATABASE_URL(): string {
        throw failure;
      },
      get UDIBO_ISSUER(): string {
        throw failure;
      },
    };
    for (const run of [
      () => runMigrate(env),
      () => runSeed([], env),
      () => runAccessToken([], env),
      () => runGrantReport([], env),
    ]) {
      await expect(run()).rejects.toBe(failure);
    }
  });
});
