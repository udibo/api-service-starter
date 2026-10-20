import { setTimeout as delay } from "node:timers/promises";

import { sql } from "drizzle-orm";
import { Client } from "pg";
import { describe, expect, inject, it, vi } from "vitest";

import { connect } from "./client.ts";

describe("connect", () => {
  it("keeps serving after Postgres terminates an idle pooled connection, logging one line", async () => {
    const url = inject("templateDatabaseUrl");
    const db = connect(url);
    using stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const { rows } = await db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      const pid = rows[0]?.pid;
      expect(pid).toBeTypeOf("number");
      const admin = new Client({ connectionString: url });
      await admin.connect();
      try {
        const terminated = await admin.query<{ gone: boolean }>(
          "select pg_terminate_backend($1, 5000) as gone",
          [pid],
        );
        expect(terminated.rows[0]?.gone).toBe(true);
      } finally {
        await admin.end();
      }
      const dropped = "Postgres closed an idle database connection";
      for (let waited = 0; waited < 100; waited++) {
        if (stderr.mock.calls.some(([text]) => String(text).includes(dropped))) break;
        await delay(50);
      }
      expect(stderr.mock.calls.map(([text]) => String(text)).join("")).toContain(dropped);
      const again = await db.execute<{ one: number }>(sql`select 1 as one`);
      expect(again.rows[0]?.one, "the next query opens a new connection").toBe(1);
    } finally {
      await db.$client.end();
    }
  });
});
