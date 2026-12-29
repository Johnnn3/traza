/**
 * Integer money arithmetic. Every ledger amount is a bigint in the smallest
 * unit: 1 USDC = 1_000_000 micro-USDC. Floating point never appears here.
 */
export const USDC_DECIMALS = 6;
export const MICRO = 1_000_000n;

export type Micro = bigint;

/** Largest amount accepted from any form, 1 billion USDC. Fits a Postgres bigint. */
export const MAX_MICRO: Micro = 1_000_000_000n * MICRO;

export function parseUnits(input: string, decimals: number): bigint | null {
  const text = input.trim();
  if (!/^\d{1,30}(\.\d*)?$|^\.\d+$/.test(text)) return null;
  const [whole = "", fraction = ""] = text.split(".");
  if (fraction.length > decimals) return null;
  return BigInt((whole || "0") + fraction.padEnd(decimals, "0"));
}

export const parseMicro = (input: string) => parseUnits(input, USDC_DECIMALS);

/** a * b / d, rounded down. Rounding down means amounts are never overstated. */
export function mulDiv(a: bigint, b: bigint, d: bigint): bigint {
  if (d === 0n) throw new RangeError("Division by zero");
  return (a * b) / d;
}

export const minBig = (a: bigint, b: bigint) => (a < b ? a : b);
export const sumBig = (values: Iterable<bigint>) => {
  let total = 0n;
  for (const v of values) total += v;
  return total;
};

/** Plain decimal string with no grouping, suitable for an input value. */
export function unitsToDecimal(value: bigint, decimals: number): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = decimals ? digits.slice(-decimals).replace(/0+$/, "") : "";
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

export function formatUnits(value: bigint | string, decimals: number, opts: { min?: number; max?: number } = {}): string {
  const { min = 0, max = decimals } = opts;
  const plain = unitsToDecimal(BigInt(value), decimals);
  const negative = plain.startsWith("-");
  const [whole = "0", fraction = ""] = (negative ? plain.slice(1) : plain).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const shown = fraction.slice(0, max).replace(/0+$/, "").padEnd(min, "0");
  return `${negative ? "-" : ""}${grouped}${shown ? `.${shown}` : ""}`;
}

/** Two decimals, truncated. Amounts under one cent keep their full precision. */
export function formatUsdc(value: bigint | string): string {
  const v = BigInt(value);
  const abs = v < 0n ? -v : v;
  return formatUnits(v, USDC_DECIMALS, abs > 0n && abs < 10_000n ? { min: 2 } : { min: 2, max: 2 });
}

export const formatUsd = (value: bigint | string) => {
  const text = formatUsdc(value);
  return text.startsWith("-") ? `-$${text.slice(1)}` : `$${text}`;
};

/** ISO 4217 exponents for the currencies we can format. Unknown codes are rejected, never guessed. */
export const CURRENCY_EXPONENT: Record<string, number> = {
  USD: 2, EUR: 2, GBP: 2, NGN: 2, CAD: 2, AUD: 2, CHF: 2, INR: 2, BRL: 2, ZAR: 2, KES: 2, GHS: 2, JPY: 0, KRW: 0,
};

export function formatFiat(minor: bigint | string, currency: string): string {
  const exponent = CURRENCY_EXPONENT[currency];
  if (exponent === undefined) return `${minor} ${currency} (minor units)`;
  const text = formatUnits(minor, exponent, { min: exponent, max: exponent });
  return currency === "USD" ? `$${text}` : `${text} ${currency}`;
}

/** Converts minor units of a USD amount (cents) to micro-USD. */
export const centsToMicro = (cents: bigint): Micro => cents * 10_000n;

/** Whole-number percentage, rounded down. */
export const percent = (part: bigint, whole: bigint) => (whole === 0n ? 0 : Number((part * 100n) / whole));
