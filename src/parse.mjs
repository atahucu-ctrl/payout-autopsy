// Input layer: turn untrusted text into rows, never throw.
// Every structural problem becomes a finding with a line number.

export const COLUMN_ALIASES = {
  id: ["id", "txid", "tx_id", "transaction_id", "reference", "ref", "payout_id", "payment_id"],
  date: ["date", "timestamp", "time", "created_at", "created", "datetime", "paid_at", "value_date"],
  amount: ["amount", "value", "total", "gross", "net_amount", "sum", "credit", "debit"],
  currency: ["currency", "ccy", "curr", "asset", "token"],
  type: ["type", "kind", "status", "direction", "category", "event"],
  fee: ["fee", "fees", "commission", "charge", "charges"],
  balance: ["balance", "running_balance", "balance_after", "closing_balance"],
  counterparty: ["counterparty", "payee", "payer", "recipient", "sender", "account", "wallet", "name", "email"],
  description: ["description", "memo", "note", "notes", "label"],
  originalId: ["original_id", "refund_of", "parent_id", "reverses", "related_id"],
};

// Cyrillic/Greek/fullwidth lookalikes that render like ASCII header letters.
// A header "аmount" (Cyrillic а) must map like "amount" AND be named, because
// homoglyph headers are how a column gets silently dropped or spoofed.
const HOMOGLYPHS = { "а":"a","е":"e","о":"o","р":"p","с":"c","х":"x","у":"y","к":"k","м":"m","н":"h","т":"t","в":"b","і":"i","ј":"j","ѕ":"s","һ":"h","ԁ":"d","ɡ":"g","α":"a","ε":"e","ι":"i","κ":"k","ν":"v","ο":"o","ρ":"p","τ":"t","υ":"u","χ":"x" };
export function foldHomoglyphs(str) {
  return String(str).replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .split("").map((c) => HOMOGLYPHS[c] || HOMOGLYPHS[c.toLowerCase()] || c).join("");
}
const normHeader = (h) => foldHomoglyphs(h).trim().toLowerCase().replace(/[\s-]+/g, "_").replace(/^\ufeff/, "");
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Map raw headers to canonical fields. Returns {map, findings}. */
export function mapColumns(headers) {
  const map = {}; const findings = []; const seen = new Set();
  headers.forEach((h, i) => {
    const n = normHeader(h);
    if (foldHomoglyphs(h) !== String(h))
      findings.push({ code: "HOMOGLYPH_HEADER", row: 1, detail: `header ${JSON.stringify(h)} contains lookalike/zero-width characters; folded to "${n}"` });
    if (seen.has(n)) findings.push({ code: "DUPLICATE_HEADER", row: 1, detail: `header "${h}" appears more than once; first wins` });
    seen.add(n);
    for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
      if (aliases.includes(n) && !(field in map)) { map[field] = i; break; }
    }
  });
  return { map, findings };
}

/** Sniff delimiter from the first non-empty line: most frequent candidate. */
export function sniffDelimiter(text) {
  const first = text.split(/\r\n|\r|\n/).find((l) => l.trim() !== "") || "";
  let best = ",", bestCount = -1;
  for (const d of [",", ";", "\t", "|"]) {
    // count outside quotes
    let count = 0, inQ = false;
    for (const ch of first) {
      if (ch === '"') inQ = !inQ;
      else if (ch === d && !inQ) count++;
    }
    if (count > bestCount) { best = d; bestCount = count; }
  }
  return best;
}

/**
 * RFC-4180-ish CSV tokenizer with recovery: an unterminated quote or a
 * stray quote produces a finding, not a crash, and parsing continues.
 * Returns { rows: string[][], findings } where rows[0] is the header row.
 */
export function parseCsv(text, delimiter = sniffDelimiter(text)) {
  const findings = []; const rows = [];
  let row = [], field = "", inQuotes = false, line = 1, fieldQuoted = false;
  const pushField = () => { row.push(field); field = ""; fieldQuoted = false; };
  const pushRow = () => { pushField(); rows.push(row); row = []; };
  const src = text.replace(/^\ufeff/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else { if (ch === "\n") line++; field += ch; }
    } else if (ch === '"' && field === "") {
      inQuotes = true; fieldQuoted = true;
    } else if (ch === '"') {
      findings.push({ code: "STRAY_QUOTE", row: line, detail: "quote inside unquoted field kept literally" });
      field += ch;
    } else if (ch === delimiter) pushField();
    else if (ch === "\r") { if (src[i + 1] === "\n") i++; pushRow(); line++; }
    else if (ch === "\n") { pushRow(); line++; }
    else field += ch;
    if (field.length > 1_000_000) {
      findings.push({ code: "FIELD_TOO_LONG", row: line, detail: "field truncated at 1,000,000 chars" });
      field = field.slice(0, 1_000_000);
    }
  }
  if (inQuotes) findings.push({ code: "UNTERMINATED_QUOTE", row: line, detail: "file ends inside a quoted field; partial field kept" });
  if (field !== "" || row.length > 0 || fieldQuoted) pushRow();
  // Drop trailing fully-empty rows (common export artefact), keep interior ones.
  while (rows.length && rows[rows.length - 1].every((c) => c.trim() === "")) rows.pop();
  return { rows, findings, delimiter };
}

/**
 * Parse any supported input into uniform records:
 * { row: number (1-based data row), fields: {canonical: rawValue}, raw }
 * plus structural findings. Formats: CSV/TSV/;/|, JSON array, JSON object
 * wrapping an array, NDJSON. Detection is by content, not extension.
 */
export function parseInput(text) {
  const findings = [];
  if (typeof text !== "string") text = String(text ?? "");
  if (text.includes("\u0000")) findings.push({ code: "NUL_BYTES", row: 0, detail: "input contains NUL bytes; they are stripped" });
  const clean = text.replace(/\u0000/g, "");
  const trimmed = clean.trim();
  if (trimmed === "") {
    return { records: [], findings: [{ code: "EMPTY_INPUT", row: 0, detail: "input is empty" }], format: "empty" };
  }
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const json = tryJson(trimmed);
    if (json.ok) { findings.push(...duplicateJsonKeyFindings(trimmed)); return recordsFromJson(json.value, findings); }
    // Maybe NDJSON: one object per line.
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim() !== "");
    if (lines.length > 1 && lines.every((l) => l.trim().startsWith("{"))) {
      const objs = []; let bad = 0;
      lines.forEach((l, i) => {
        const r = tryJson(l);
        if (r.ok) objs.push(r.value);
        else { bad++; findings.push({ code: "BAD_JSON_LINE", row: i + 1, detail: "line is not valid JSON; skipped" }); }
      });
      if (objs.length) return { ...recordsFromJson(objs, findings), format: "ndjson" };
    }
    findings.push({ code: "BAD_JSON", row: 0, detail: "starts like JSON but does not parse; falling back to CSV" });
  }
  return recordsFromCsv(clean, findings);
}

/** JSON.parse silently keeps the last duplicate key; scan raw text so a
 *  {"amount":"1.00","amount":"999.00"} row is named, not silently resolved. */
export function duplicateJsonKeyFindings(text) {
  const findings = []; const stack = []; let i = 0;
  const readString = () => { let out = ""; i++; // opening quote
    while (i < text.length) { const c = text[i++];
      if (c === "\\") { const e = text[i++];
        if (e === "u") { out += String.fromCharCode(parseInt(text.slice(i, i + 4), 16) || 0); i += 4; }
        else out += { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" }[e] ?? e; }
      else if (c === '"') break; else out += c; }
    return out; };
  while (i < text.length) {
    const c = text[i];
    if (c === '"') { const str = readString();
      let j = i; while (j < text.length && /\s/.test(text[j])) j++;
      const top = stack[stack.length - 1];
      if (text[j] === ":" && top && top.type === "object") {
        if (top.keys.has(str)) findings.push({ code: "DUPLICATE_JSON_KEY", row: 0,
          detail: `key ${JSON.stringify(str)} appears twice in one JSON object; JSON.parse kept only the last value` });
        top.keys.add(str);
      }
    } else if (c === "{") { stack.push({ type: "object", keys: new Set() }); i++; }
    else if (c === "[") { stack.push({ type: "array" }); i++; }
    else if (c === "}" || c === "]") { stack.pop(); i++; }
    else i++;
  }
  return findings;
}

function tryJson(s) {
  try { return { ok: true, value: JSON.parse(s) }; }
  catch { return { ok: false }; }
}

function recordsFromJson(value, findings) {
  let arr = null;
  if (Array.isArray(value)) arr = value;
  else if (value && typeof value === "object") {
    for (const key of ["data", "transactions", "payouts", "rows", "items", "results", "ledger"]) {
      if (Array.isArray(value[key])) { arr = value[key]; break; }
    }
    if (!arr) arr = [value];
  }
  if (!arr) {
    return { records: [], format: "json",
      findings: [...findings, { code: "JSON_NOT_A_LEDGER", row: 0, detail: "JSON top level is not an array or object" }] };
  }
  const records = [];
  arr.forEach((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      findings.push({ code: "ROW_NOT_AN_OBJECT", row: i + 1, detail: `entry is ${Array.isArray(item) ? "an array" : typeof item}; skipped` });
      return;
    }
    const fields = {};
    const byNorm = Object.create(null);
    for (const [k, v] of Object.entries(item)) {
      if (DANGEROUS_KEYS.has(k)) {
        findings.push({ code: "PROTOTYPE_POLLUTION_KEY", row: i + 1,
          detail: `key ${JSON.stringify(k)} ignored; prototype-pollution keys never reach the engine` });
        continue;
      }
      const n = normHeader(k);
      if (foldHomoglyphs(k) !== k) findings.push({ code: "HOMOGLYPH_HEADER", row: i + 1,
        detail: `key ${JSON.stringify(k)} contains lookalike characters; folded to "${n}"` });
      byNorm[n] = v;
    }
    for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
      for (const a of aliases) if (a in byNorm) { fields[field] = byNorm[a]; break; }
    }
    // Nested amount object: {"amount":{"value":"12.00","currency":"EUR"}}
    if (fields.amount && typeof fields.amount === "object" && !Array.isArray(fields.amount)) {
      const nested = fields.amount;
      const inner = nested.value ?? nested.amount ?? nested.minor ?? nested.total;
      findings.push({ code: "NESTED_AMOUNT_OBJECT", row: i + 1,
        detail: "amount is a nested object; unwrapped its value/currency explicitly" });
      if (fields.currency === undefined && (nested.currency ?? nested.ccy))
        fields.currency = nested.currency ?? nested.ccy;
      fields.amount = inner;
    } else if (Array.isArray(fields.amount)) {
      findings.push({ code: "NESTED_AMOUNT_OBJECT", row: i + 1,
        detail: "amount is an array, not a scalar; rejected as not-a-number" });
    }
    records.push({ row: i + 1, fields, raw: item });
  });
  return { records, findings, format: "json" };
}

function recordsFromCsv(text, findings) {
  const { rows, findings: csvFindings, delimiter } = parseCsv(text);
  findings.push(...csvFindings);
  if (rows.length === 0) {
    return { records: [], format: "csv",
      findings: [...findings, { code: "EMPTY_INPUT", row: 0, detail: "no rows found" }] };
  }
  const headers = rows[0];
  const { map, findings: mapFindings } = mapColumns(headers);
  findings.push(...mapFindings);
  if (!("amount" in map)) {
    findings.push({ code: "NO_AMOUNT_COLUMN", row: 1,
      detail: `no recognisable amount column in headers [${headers.join(", ")}]` });
  }
  const records = [];
  for (let i = 1; i < rows.length; i++) {
    const cells = rows[i];
    if (cells.every((c) => c.trim() === "")) {
      findings.push({ code: "BLANK_ROW", row: i + 1, detail: "blank row skipped" });
      continue;
    }
    if (cells.length !== headers.length) {
      findings.push({ code: "RAGGED_ROW", row: i + 1,
        detail: `row has ${cells.length} cells, header has ${headers.length}; missing cells treated as empty, extras ignored` });
    }
    const fields = {};
    for (const [field, idx] of Object.entries(map)) fields[field] = cells[idx] ?? "";
    records.push({ row: i + 1, fields, raw: cells });
  }
  if (records.length === 0 && rows.length > 1) { /* findings already explain */ }
  else if (rows.length === 1) {
    findings.push({ code: "HEADER_ONLY", row: 1, detail: "file has a header but no data rows" });
  }
  return { records, findings, format: delimiter === "\t" ? "tsv" : "csv", headers };
}

/**
 * Parse a timestamp exactly enough to order rows and catch lies.
 * Returns { ok, epochMs: number|null, issues: string[] }.
 * Ambiguity is reported, never silently resolved: 03/04/2026 is flagged.
 */
export function parseTimestamp(raw) {
  const issues = [];
  if (raw === null || raw === undefined || String(raw).trim() === "") {
    return { ok: false, epochMs: null, issues: ["MISSING_DATE"] };
  }
  if (typeof raw === "number") {
    // epoch seconds vs milliseconds: magnitude decides, flagged either way
    if (Math.abs(raw) >= 1e12) return { ok: true, epochMs: raw, issues: ["EPOCH_MS"] };
    if (Math.abs(raw) >= 1e9) return { ok: true, epochMs: raw * 1000, issues: ["EPOCH_SECONDS"] };
    return { ok: false, epochMs: null, issues: ["DATE_NOT_RECOGNISED"] };
  }
  const s = String(raw).trim();
  if (/^\d{10}$/.test(s)) return { ok: true, epochMs: Number(s) * 1000, issues: ["EPOCH_SECONDS"] };
  if (/^\d{13}$/.test(s)) return { ok: true, epochMs: Number(s), issues: ["EPOCH_MS"] };

  // ISO 8601, with or without timezone.
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/);
  if (iso) {
    const [, y, mo, d, h = "0", mi = "0", sec = "0", frac = "", tz] = iso;
    if (!validDate(+y, +mo, +d) || +h > 23 || +mi > 59 || +sec > 60) {
      return { ok: false, epochMs: null, issues: ["INVALID_DATE"] };
    }
    if (!tz && s.includes("T")) issues.push("NAIVE_TIMESTAMP_NO_TIMEZONE");
    const ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, Math.min(+sec, 59),
      Number((frac + "000").slice(0, 3) || 0));
    let epochMs = ms;
    if (tz && tz !== "Z") {
      const sign = tz[0] === "-" ? -1 : 1;
      const digits = tz.slice(1).replace(":", "");
      const offMin = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2)));
      if (Math.abs(offMin) > 14 * 60) return { ok: false, epochMs: null, issues: ["INVALID_TIMEZONE_OFFSET"] };
      epochMs = ms - offMin * 60000;
    }
    return { ok: true, epochMs, issues };
  }

  // YYYY/MM/DD is unambiguous.
  const ymd = s.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  if (ymd) {
    if (!validDate(+ymd[1], +ymd[2], +ymd[3])) {
      return { ok: false, epochMs: null, issues: ["INVALID_DATE"] };
    }
    return { ok: true, epochMs: Date.UTC(+ymd[1], +ymd[2] - 1, +ymd[3]),
             issues: ["NAIVE_TIMESTAMP_NO_TIMEZONE"] };
  }
  // Slash dates: unambiguous only when one side exceeds 12.
  const slash = s.match(/^(\d{1,2})[/.](\d{1,2})[/.](\d{4})(?:[ ,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (slash) {
    const [, a, b, y, h = "0", mi = "0", sec = "0"] = slash;
    let day, month;
    if (+a > 12 && +b <= 12) { day = +a; month = +b; }
    else if (+b > 12 && +a <= 12) { month = +a; day = +b; issues.push("US_DATE_FORMAT"); }
    else { day = +a; month = +b; issues.push("AMBIGUOUS_DATE_DDMM_OR_MMDD"); }
    if (!validDate(+y, month, day)) return { ok: false, epochMs: null, issues: ["INVALID_DATE"] };
    issues.push("NAIVE_TIMESTAMP_NO_TIMEZONE");
    return { ok: true, epochMs: Date.UTC(+y, month - 1, day, +h, +mi, +sec), issues };
  }
  return { ok: false, epochMs: null, issues: ["DATE_NOT_RECOGNISED"] };
}

function validDate(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
