import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "bin/payout-autopsy.mjs");
const run = (args, input) =>
  spawnSync(process.execPath, [cli, ...args], { input, encoding: "utf8" });

test("exit 0 clean, 2 anomalies, 1 unreadable/missing", () => {
  assert.equal(run([join(root, "samples/clean.csv")]).status, 0);
  assert.equal(run([join(root, "samples/messy.csv")]).status, 2);
  assert.equal(run([join(root, "samples/does-not-exist.csv")]).status, 1);
  assert.equal(run(["-"], "").status, 1);
  assert.equal(run([]).status, 1);
});

test("stdin + --expect reconciliation", () => {
  const csv = "id,date,amount,currency,type\na,2026-12-01,10.00,USD,income\n";
  assert.equal(run(["-", "--expect", "USD=10.00"], csv).status, 0);
  const bad = run(["-", "--expect", "USD=10.01"], csv);
  assert.equal(bad.status, 2);
  assert.match(bad.stdout, /MISMATCH/);
});

test("--json output parses and carries minor units as strings", () => {
  const out = run([join(root, "samples/messy.csv"), "--json"]).stdout;
  const report = JSON.parse(out);
  assert.equal(report.verdict, "ANOMALIES_FOUND");
  const usd = report.totals.find((t) => t.currency === "USD");
  assert.equal(usd.net, "853.13");
  assert.equal(usd.netMinorUnits, "85313");
});

test("hostile stdin never crashes with a stack trace", () => {
  for (const junk of ["\u0000\u0001\u0002", "{{{{", '"unterminated', "💸,💸\n💸,💸",
                      "id,amount\n" + "x,9".repeat(20000)]) {
    const r = run(["-"], junk);
    assert.ok([0, 1, 2].includes(r.status), `status ${r.status}`);
    assert.ok(!/at .*\.mjs:\d+/.test(r.stderr), r.stderr);
  }
});
