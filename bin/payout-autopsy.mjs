#!/usr/bin/env node
// payout-autopsy — audit a messy payout/ledger file exactly.
// Exit codes: 0 clean · 2 anomalies found · 1 unreadable / usage error.
import { readFileSync } from "node:fs";
import { parseInput } from "../src/parse.mjs";
import { audit } from "../src/audit.mjs";
import { renderText, toJsonable } from "../src/report.mjs";

const HELP = `payout-autopsy — deterministic auditor for messy payout/ledger files

usage:
  payout-autopsy <file.csv|file.json|-> [--json] [--currency USD]
                 [--expect USD=123.45] [--expect EUR=-9.99] [--strict]

  -                 read from stdin
  --json            machine-readable report (minor units as strings)
  --currency CODE   currency assumed when a row has none (default USD)
  --expect C=AMT    reconcile net total per currency against an expected value
  --strict          info-level anomalies also fail (exit 2)

exit codes: 0 clean · 2 anomalies found · 1 unreadable or usage error
`;

function main(argv) {
  const args = { json: false, strict: false, currency: "USD", expected: {}, file: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { process.stdout.write(HELP); return 0; }
    else if (a === "--json") args.json = true;
    else if (a === "--strict") args.strict = true;
    else if (a === "--currency") args.currency = argv[++i] || "USD";
    else if (a === "--expect") {
      const spec = argv[++i] || "";
      const eq = spec.indexOf("=");
      if (eq < 1) { process.stderr.write(`bad --expect "${spec}", want CUR=AMOUNT\n`); return 1; }
      args.expected[spec.slice(0, eq)] = spec.slice(eq + 1);
    } else if (a.startsWith("--")) {
      process.stderr.write(`unknown flag ${a}\n\n${HELP}`); return 1;
    } else if (args.file === null) args.file = a;
    else { process.stderr.write(`unexpected extra argument ${a}\n`); return 1; }
  }
  if (!args.file) { process.stderr.write(HELP); return 1; }

  let text;
  try {
    text = args.file === "-" ? readFileSync(0, "utf8") : readFileSync(args.file, "utf8");
  } catch (err) {
    process.stderr.write(`cannot read ${args.file}: ${err.code || err.message}\n`);
    return 1;
  }
  const result = audit(parseInput(text),
    { defaultCurrency: args.currency, expected: args.expected });
  process.stdout.write(args.json
    ? JSON.stringify(toJsonable(result), null, 2) + "\n"
    : renderText(result, args.file === "-" ? "stdin" : args.file));
  if (result.verdict === "UNREADABLE") return 1;
  if (result.verdict === "ANOMALIES_FOUND") return 2;
  if (args.strict && result.counts.info > 0) return 2;
  return 0;
}

process.exitCode = main(process.argv.slice(2));
