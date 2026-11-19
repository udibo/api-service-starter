import { randomUUID } from "node:crypto";

import { Pool } from "pg";
import { afterAll, describe, expect, inject, it, vi } from "vitest";

import { reportStore } from "../data/reports.ts";
import { connect } from "./client.ts";
import { runSeed } from "./seed.ts";

const url = inject("templateDatabaseUrl");
const db = connect(url);

afterAll(async () => {
  await db.$client.end();
});

function captured(): {
  out: string[];
  err: string[];
  output: { out: (t: string) => void; err: (t: string) => void };
} {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, output: { out: (text) => out.push(text), err: (text) => err.push(text) } };
}

describe("pnpm db:seed", () => {
  it("seeds sample reports into the named organization alone, and only once", async () => {
    const seeded = `org-seeded-${randomUUID()}`;
    const bystander = `org-bystander-${randomUUID()}`;
    await reportStore(db).add(bystander, "someone", { title: "Kept", body: "" });
    using end = vi.spyOn(Pool.prototype, "end");
    const printed: string[] = [];
    for (let run = 0; run < 2; run++) {
      const { out, err, output } = captured();
      expect(await runSeed([seeded], { DATABASE_URL: url }, output)).toBe(0);
      expect(err).toEqual([]);
      printed.push(out.join(""));
    }
    expect(end).toHaveBeenCalledTimes(2);
    expect(printed).toEqual([
      `Added 2 sample reports to ${seeded}.\n`,
      `${seeded} already has reports; added none.\n`,
    ]);
    const reports = await reportStore(db).list(seeded);
    expect(reports.map(({ title, body, createdBy }) => ({ title, body, createdBy }))).toEqual([
      { title: "Quarterly revenue", body: expect.stringMatching(/\S/), createdBy: "seed" },
      { title: "Customer interviews", body: expect.stringMatching(/\S/), createdBy: "seed" },
    ]);
    expect((await reportStore(db).list(bystander)).map(({ title }) => title)).toEqual(["Kept"]);
  });

  it("names what is missing and exits nonzero", async () => {
    const noOrganization = captured();
    expect(await runSeed([], { DATABASE_URL: url }, noOrganization.output)).toBe(1);
    expect(noOrganization.err.join("")).toContain("pnpm db:seed <organization-id>");
    const noDatabase = captured();
    expect(await runSeed(["org"], {}, noDatabase.output)).toBe(1);
    expect(noDatabase.err.join("")).toBe("Cannot start: missing DATABASE_URL. See README.md.\n");
    expect(noDatabase.out).toEqual([]);
  });
});
