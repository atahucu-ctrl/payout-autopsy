// Rendering: human report for terminals, JSON for machines.
// BigInt never reaches JSON.stringify directly; minor units are strings.

import { formatMoney } from "./money.mjs";

export function toJsonable(result) {
  return {
    tool: "payout-autopsy",
    format: result.format,
    verdict: result.verdict,
    rowsAudited: result.rowsAudited,
    rowsExcluded: result.rowsExcluded,
    anomalyCounts: result.counts,
    totals: result.totals.map((t) => ({
      currency: t.currency, rows: t.rows, settledRows: t.settledRows,
      excludedRows: t.excludedRows,
      in: fmt(t.in, t.currency), out: fmt(t.out, t.currency),
      refunds: fmt(t.refunds, t.currency), fees: fmt(t.fees, t.currency),
      net: fmt(t.net, t.currency), pendingNet: fmt(t.pendingNet, t.currency),
      netMinorUnits: t.net.toString(),
    })),
    reconciliation: result.reconciliation.map((r) => ({
      currency: r.currency, expected: fmt(r.expected, r.currency),
      actual: fmt(r.actual, r.currency), delta: fmt(r.delta, r.currency),
      match: r.match,
    })),
    anomalies: result.anomalies,
  };
}

const fmt = (minor, currency) => formatMoney(minor, currency);

export function renderText(result, sourceName = "ledger") {
  const lines = [];
  lines.push(`PAYOUT AUTOPSY — ${sourceName} (${result.format})`);
  lines.push(`verdict: ${result.verdict}   rows audited: ${result.rowsAudited}` +
    `   excluded: ${result.rowsExcluded}` +
    `   anomalies: ${result.counts.error} error / ${result.counts.warn} warn / ${result.counts.info} info`);
  lines.push("");
  if (result.totals.length === 0) lines.push("no totals — nothing readable was found");
  for (const t of result.totals) {
    lines.push(`${t.currency}  net ${fmt(t.net, t.currency)}` +
      `  (in ${fmt(t.in, t.currency)} - out ${fmt(t.out, t.currency)}` +
      ` + refunds ${fmt(t.refunds, t.currency)} - fees ${fmt(t.fees, t.currency)})` +
      (t.pendingNet !== 0n ? `  pending ${fmt(t.pendingNet, t.currency)}` : "") +
      `  [${t.settledRows} settled rows]`);
  }
  for (const r of result.reconciliation) {
    lines.push(`reconcile ${r.currency}: expected ${fmt(r.expected, r.currency)}` +
      ` actual ${fmt(r.actual, r.currency)} delta ${fmt(r.delta, r.currency)}` +
      (r.match ? "  MATCH" : "  MISMATCH"));
  }
  if (result.anomalies.length) {
    lines.push("");
    lines.push("anomalies (row = line in source, header is row 1):");
    const MAX_SHOWN = 200;
    for (const a of result.anomalies.slice(0, MAX_SHOWN)) {
      lines.push(`  [${a.severity}] row ${a.row} ${a.code}` +
        (a.id ? ` id=${a.id}` : "") + ` — ${a.detail}`);
    }
    if (result.anomalies.length > MAX_SHOWN) {
      const byCode = {};
      for (const a of result.anomalies) byCode[a.code] = (byCode[a.code] || 0) + 1;
      lines.push(`  … and ${result.anomalies.length - MAX_SHOWN} more ` +
        `(full list in --json). Counts by code: ` +
        Object.entries(byCode).sort((x, y) => y[1] - x[1])
          .map(([c, n]) => `${c}×${n}`).join(", "));
    }
  } else {
    lines.push("");
    lines.push("anomalies: none. The ledger reconciles exactly.");
  }
  return lines.join("\n") + "\n";
}
