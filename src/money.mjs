// Exact money: every amount is a BigInt count of minor units.
// No float ever touches a value. Parsing is total: it returns a result
// object instead of throwing, so hostile input becomes a named finding.

export const CURRENCY_EXPONENTS = {
  USD: 2, EUR: 2, GBP: 2, IDR: 2, SGD: 2, AUD: 2, CAD: 2, CHF: 2,
  CNY: 2, INR: 2, BRL: 2, ZAR: 2, AED: 2, THB: 2, MYR: 2, PHP: 2,
  JPY: 0, KRW: 0, VND: 0, CLP: 0, ISK: 0,
  KWD: 3, BHD: 3, OMR: 3, JOD: 3, TND: 3,
  BTC: 8, ETH: 18, SOL: 9, USDT: 6, USDC: 6, DAI: 18,
};

const SYMBOLS = { $: "USD", "€": "EUR", "£": "GBP", "¥": "JPY", "₹": "INR", "₩": "KRW" };

export function exponentFor(currency) {
  return Object.prototype.hasOwnProperty.call(CURRENCY_EXPONENTS, currency)
    ? CURRENCY_EXPONENTS[currency]
    : null;
}

/**
 * Parse a messy amount into exact minor units.
 * Accepts: "1,234.56" "1.234,56" "(42.00)" "-7" "+7" "$9.99" "9.99 USD"
 *          "1e3" "0.00000001" 1234.56 (number, via its shortest string)
 * Returns { ok, minor: BigInt|null, currency: string|null, issues: string[] }
 * Issues are stable codes; the caller turns them into anomalies.
 */
export function parseMoney(raw, currencyHint = null) {
  const issues = [];
  if (raw === null || raw === undefined) return fail(["MISSING_AMOUNT"]);
  if (typeof raw === "boolean") return fail(["AMOUNT_NOT_A_NUMBER"]);
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return fail(["AMOUNT_NOT_FINITE"]);
    // A JSON number has already lost precision beyond 2^53; say so loudly
    // when it cannot be an exact minor-unit count at the hinted exponent.
    raw = String(raw);
    issues.push("AMOUNT_AS_FLOAT");
  }
  if (typeof raw !== "string") return fail(["AMOUNT_NOT_A_NUMBER"]);
  // Fullwidth digits/punctuation (common in CJK exports) normalise to ASCII.
  let s = raw.replace(/[０-９．，－＋]/g, (c) =>
    String.fromCharCode(c.charCodeAt(0) - 0xfee0)).trim();
  if (s === "") return fail(["MISSING_AMOUNT"]);
  if (s.length > 200) return fail(["AMOUNT_TOO_LONG"]);

  let currency = currencyHint ? String(currencyHint).trim().toUpperCase() : null;

  // Currency symbol prefix/suffix.
  for (const [sym, code] of Object.entries(SYMBOLS)) {
    if (s.startsWith(sym) || s.endsWith(sym)) {
      if (currency && currency !== code) issues.push("CURRENCY_SYMBOL_MISMATCH");
      currency = currency || code;
      s = s.replace(sym, "").trim();
      break;
    }
  }
  // ISO code prefix/suffix, e.g. "USD 12.00" or "12.00usd".
  const codeMatch = s.match(/^([A-Za-z]{3,5})\s*(.+)$/) || s.match(/^(.+?)\s*([A-Za-z]{3,5})$/);
  if (codeMatch) {
    const maybe = (codeMatch[1].length <= 5 && /[A-Za-z]/.test(codeMatch[1]) && !/\d/.test(codeMatch[1]))
      ? codeMatch[1] : codeMatch[2];
    const rest = maybe === codeMatch[1] ? codeMatch[2] : codeMatch[1];
    if (/^[A-Za-z]{3,5}$/.test(maybe) && /\d/.test(rest)) {
      const code = maybe.toUpperCase();
      if (currency && currency !== code) issues.push("CURRENCY_CODE_MISMATCH");
      currency = currency || code;
      s = rest.trim();
    }
  }

  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1).trim(); issues.push("PARENTHESISED_NEGATIVE"); }
  if (s.startsWith("-") || s.startsWith("−")) { negative = true; s = s.slice(1).trim(); }
  else if (s.startsWith("+")) { s = s.slice(1).trim(); }
  if (s.endsWith("-")) { negative = true; s = s.slice(0, -1).trim(); issues.push("TRAILING_MINUS"); }

  // Scientific notation, expanded exactly with BigInt scaling.
  const sci = s.match(/^(\d+(?:[.,]\d+)?)[eE]([+-]?\d+)$/);
  if (sci) {
    issues.push("SCIENTIFIC_NOTATION");
    const exp = Number(sci[2]);
    if (!Number.isSafeInteger(exp) || Math.abs(exp) > 100) return fail(["AMOUNT_OUT_OF_RANGE"], issues);
    const mantissa = sci[1].replace(",", ".");
    const [ip, fp = ""] = mantissa.split(".");
    const digits = (ip + fp).replace(/^0+(?=\d)/, "");
    const scale = exp - fp.length; // value = digits * 10^scale
    return finish(digits, scale, negative, currency, issues);
  }

  // Grouping / decimal separators. The last separator wins as decimal point
  // only when what follows it is not a 3-digit group repeated pattern.
  s = s.replace(/[\s  ']/g, ""); // spaces & apostrophe grouping (1'234.56)
  if (!/^[\d.,]+$/.test(s)) return fail(["AMOUNT_NOT_A_NUMBER"], issues);
  const lastDot = s.lastIndexOf("."), lastComma = s.lastIndexOf(",");
  let intPart = s, fracPart = "";
  if (lastDot >= 0 && lastComma >= 0) {
    const dec = lastDot > lastComma ? "." : ",";
    const grp = dec === "." ? "," : ".";
    const at = s.lastIndexOf(dec);
    intPart = s.slice(0, at).split(grp).join("");
    fracPart = s.slice(at + 1);
    if (intPart.includes(dec)) return fail(["AMOUNT_NOT_A_NUMBER"], issues);
  } else if (lastComma >= 0) {
    // "1,234" is ambiguous: grouping or decimal? A single comma followed by
    // exactly 3 digits and nothing else is treated as grouping (en-US style)
    // and flagged, because guessing silently is how ledgers go wrong.
    const parts = s.split(",");
    if (parts.length === 2 && parts[1].length !== 3) { intPart = parts[0]; fracPart = parts[1]; }
    else if (parts.every((p, i) => i === 0 || p.length === 3)) {
      intPart = parts.join(""); issues.push("AMBIGUOUS_GROUPING_COMMA");
    } else return fail(["AMOUNT_NOT_A_NUMBER"], issues);
  } else if (lastDot >= 0) {
    const parts = s.split(".");
    if (parts.length === 2) { intPart = parts[0]; fracPart = parts[1]; }
    else if (parts.every((p, i) => i === 0 || p.length === 3)) {
      intPart = parts.join(""); issues.push("AMBIGUOUS_GROUPING_DOT");
    } else return fail(["AMOUNT_NOT_A_NUMBER"], issues);
  }
  if (intPart === "" && fracPart === "") return fail(["AMOUNT_NOT_A_NUMBER"], issues);
  if (!/^\d*$/.test(intPart) || !/^\d*$/.test(fracPart)) return fail(["AMOUNT_NOT_A_NUMBER"], issues);
  const digits = (intPart || "0") + fracPart;
  return finish(digits, -fracPart.length, negative, currency, issues);
}

function fail(codes, prior = []) {
  return { ok: false, minor: null, currency: null, issues: [...prior, ...codes] };
}

// value = digits * 10^scale, expressed in minor units of `currency`.
function finish(digits, scale, negative, currency, issues) {
  const exp = currency ? exponentFor(currency) : null;
  if (currency && exp === null) issues.push("UNKNOWN_CURRENCY");
  const target = exp ?? 2; // unknown currency: assume 2, but flagged above
  const shift = scale + target;
  let minor;
  const d = BigInt(digits || "0");
  if (shift >= 0) {
    minor = d * 10n ** BigInt(shift);
  } else {
    const divisor = 10n ** BigInt(-shift);
    minor = d / divisor;
    const remainder = d % divisor;
    if (remainder !== 0n) {
      // Sub-minor precision would be silently rounded by a float pipeline.
      // We truncate toward zero and report the exact lost remainder.
      issues.push("SUB_MINOR_PRECISION");
      return { ok: true, minor: negative ? -minor : minor, currency, issues,
               lostRemainder: (negative ? -remainder : remainder).toString(),
               lostScale: -shift };
    }
  }
  return { ok: true, minor: negative ? -minor : minor, currency, issues };
}

/** Format minor units back to a canonical decimal string. Exact inverse. */
export function formatMoney(minor, currency) {
  const exp = exponentFor(currency) ?? 2;
  const neg = minor < 0n;
  const abs = (neg ? -minor : minor).toString().padStart(exp + 1, "0");
  const int = exp === 0 ? abs : abs.slice(0, -exp);
  const frac = exp === 0 ? "" : "." + abs.slice(-exp);
  return (neg ? "-" : "") + int + frac;
}
