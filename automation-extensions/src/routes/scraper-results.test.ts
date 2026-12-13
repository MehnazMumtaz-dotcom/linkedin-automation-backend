import assert from "node:assert/strict";
import { test } from "node:test";
import * as accountScope from "../lib/accountScope";
import { supabase } from "../lib/supabase";
import { saveResult, listResults, clearResults } from "./scraper-results";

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

const result = (vanity: string, hour: number, posts = 1) => ({
  profile: { name: vanity, vanityName: vanity },
  posts: Array.from({ length: posts }, (_, i) => ({ urn: `${vanity}-${i}` })),
  scrapedAt: `2026-12-13T${hour}:00:00.000Z`,
});

test("scraper results keep every profile, replace a rescrape with the newer one, and clear", async () => {
  await call(saveResult, "POST", { body: { account: ME, result: result("Jane-Doe", 12, 3) } });
  await call(saveResult, "POST", { body: { account: ME, result: result("john-roe", 13, 2) } });
  const older = await call(saveResult, "POST", { body: { account: ME, result: result("jane-doe", 10, 1) } });
  assert.equal(older.body.saved, false);
  const list = await call(listResults, "GET", { query: { account: ME } });
  assert.equal(list.body.results.length, 2);
  await call(clearResults, "DELETE", { query: { account: ME } });
  assert.equal(rows.length, 0);
});

test("scraper results refuse another account and report a missing table", async () => {
  const wrong = await call(saveResult, "POST", { body: { account: "urn:li:fsd_profile:OTHER", result: result("a-b", 11) } });
  assert.equal(wrong.body.reason, "account-changed");
  assert.equal(rows.length, 0);
  tableMissing = true;
  const missing = await call(listResults, "GET", { query: { account: ME } });
  assert.equal(missing.body.reason, "table-missing");
});
