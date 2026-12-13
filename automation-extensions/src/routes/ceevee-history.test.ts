import assert from "node:assert/strict";
import { test } from "node:test";
import * as accountScope from "../lib/accountScope";
import { supabase } from "../lib/supabase";
import { saveReport, listReports, deleteReport, reportKey } from "./ceevee-history";

const ME = "urn:li:fsd_profile:ME";
let rows: any[] = [];
let tableMissing = false;

// Just enough of the Supabase query builder for these routes, over an array.
function fakeTable() {
  const filters: [string, string][] = [];
  let op = "select", payload: any;
  const matches = (r: any) => filters.every(([k, v]) => r[k] === v);
  const q: any = {
    select: () => q, order: () => q, limit: () => q,
    eq: (k: string, v: string) => (filters.push([k, v]), q),
    delete: () => ((op = "delete"), q),
    upsert: (row: any) => ((op = "upsert"), (payload = row), q),
    then(done: (r: any) => void) {
      if (tableMissing) return done({ data: null, error: { code: "PGRST205" } });
      if (op === "delete") rows = rows.filter((r) => !matches(r));
      if (op === "upsert") rows = [...rows.filter((r) => !(r.account_urn === payload.account_urn && r.profile_key === payload.profile_key)), payload];
      done({ data: rows.filter(matches), error: null });
    },
  };
  return q;
}
(supabase as any).from = fakeTable;
(accountScope as any).currentAccountUrn = async () => ME;

async function call(handler: any, method: string, { body = {}, query = {} } = {}) {
  const out: any = { status: 200 };
  const res: any = { status: (s: number) => ((out.status = s), res), json: (b: any) => (out.body = b) };
  await handler({ method, body, query }, res);
  return out;
}

const report = (vanity: string, hour: number, summary = "s") => ({
  profile: { name: vanity, vanityName: vanity }, report: { summary }, meta: { generatedAt: `2026-12-12T${hour}:00:00.000Z` },
});

test("ceevee history saves one report per profile, keeps the newest, and deletes", async () => {
  await call(saveReport, "POST", { body: { account: ME, report: report("Jane-Doe", 12, "new") } });
  const older = await call(saveReport, "POST", { body: { account: ME, report: report("jane-doe", 10, "old") } });
  assert.equal(older.body.saved, false);
  const list = await call(listReports, "GET", { query: { account: ME } });
  assert.deepEqual(list.body.reports.map((r: any) => r.report.summary), ["new"]);
  await call(deleteReport, "DELETE", { query: { account: ME, key: reportKey(report("Jane-Doe", 12)) } });
  assert.equal(rows.length, 0);
});

test("ceevee history refuses another account and reports a missing table", async () => {
  const wrong = await call(saveReport, "POST", { body: { account: "urn:li:fsd_profile:OTHER", report: report("a-b", 11) } });
  assert.equal(wrong.body.reason, "account-changed");
  assert.equal(rows.length, 0);
  tableMissing = true;
  const missing = await call(listReports, "GET", { query: { account: ME } });
  assert.deepEqual([missing.status, missing.body.reason], [503, "table-missing"]);
});
