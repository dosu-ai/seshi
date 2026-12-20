import * as z from "zod";

const DURATION_UNITS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
type DurationUnit = keyof typeof DURATION_UNITS;

const BYTE_UNITS = {
  B: 1,
  KB: 1000,
  MB: 1000 ** 2,
  GB: 1000 ** 3,
  KiB: 1024,
  MiB: 1024 ** 2,
  GiB: 1024 ** 3,
};
type ByteUnit = keyof typeof BYTE_UNITS;

export const DURATION_PATTERN = /^(\d+)(ms|s|m|h|d|w)$/;
export const BYTES_PATTERN = /^(\d+)\s*(B|KB|MB|GB|KiB|MiB|GiB)$/;

export function parseDuration(text: string): number | undefined {
  const match = DURATION_PATTERN.exec(text.trim());
  if (!match) return undefined;
  return Number(match[1]) * DURATION_UNITS[match[2] as DurationUnit];
}

/** A date, or an RFC 3339 time with its offset, whole: `Date.parse` alone reads `7` as July 2001,
 * `2026-11-01junk` as June 11, `T24:00` as the next day, and a time with no offset in whatever
 * time zone the machine is in. */
const TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/;

/** The first and last instants RFC 3339 can write in UTC: past them, `toISOString` gives a
 * six-digit year (`9999-12-31T23:00-02:00` is `+010000-01-01T01:00Z`). */
const FIRST_TIME = Date.parse("0000-01-01T00:00:00Z");
export const LAST_TIME = Date.parse("9999-12-31T23:59:59.999Z");

/** `TIME_PATTERN` as milliseconds, on a day its month has and within `FIRST_TIME`..`LAST_TIME`,
 * trimmed as `parseDuration` is; undefined for anything else. */
export function parseTime(text: string): number | undefined {
  const trimmed = text.trim();
  const day = TIME_PATTERN.exec(trimmed);
  if (!day) return undefined;
  const [year, month, date] = [Number(day[1]), Number(day[2]) - 1, Number(day[3])];
  // Not `Date.UTC`, which reads years 0 to 99 as 1900 to 1999.
  const check = new Date(0);
  check.setUTCFullYear(year, month, date);
  if (check.getUTCMonth() !== month || check.getUTCDate() !== date) return undefined;
  // With a `T`: `Date.parse` reads years 0 to 99 after a space as 1950 to 2049.
  const ms = Date.parse(
    trimmed.length > 10 ? `${trimmed.slice(0, 10)}T${trimmed.slice(11)}`.toUpperCase() : trimmed,
  );
  return ms >= FIRST_TIME && ms <= LAST_TIME ? ms : undefined;
}

/** An age back from `now` (`7d`, `24h`) or a time `parseTime` takes, as milliseconds;
 * undefined for neither. */
export function parseTimeOrAge(text: string, now: number): number | undefined {
  const ago = parseDuration(text);
  return ago !== undefined ? now - ago : parseTime(text);
}

export function formatDuration(ms: number): string {
  if (ms === 0) return "0s";
  for (const unit of ["d", "h", "m", "s"] as const) {
    if (ms % DURATION_UNITS[unit] === 0) return `${ms / DURATION_UNITS[unit]}${unit}`;
  }
  return `${ms}ms`;
}

export function parseBytes(text: string): number | undefined {
  const match = BYTES_PATTERN.exec(text.trim());
  if (!match) return undefined;
  return Number(match[1]) * BYTE_UNITS[match[2] as ByteUnit];
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0B";
  for (const unit of ["GiB", "MiB", "KiB"] as const) {
    if (bytes % BYTE_UNITS[unit] === 0) return `${bytes / BYTE_UNITS[unit]}${unit}`;
  }
  return `${bytes}B`;
}

export const FORMAT_KEY = "x-seshi-format";

/** A regex source matching the decimal integers 0 to `n`, leading zeros allowed: a schema
 * pattern for a bounded count, which JSON Schema cannot compare as a number in a string. */
function upToPattern(n: number): string {
  const digits = String(n);
  const k = digits.length;
  const alternatives = k > 1 ? [`\\d{1,${k - 1}}`] : [];
  for (let i = 0; i < k; i++) {
    const low = i === 0 && k > 1 ? 1 : 0;
    const high = Number(digits[i]) - 1;
    if (high < low) continue;
    const digit = low === high ? String(low) : `[${low}-${high}]`;
    const rest = k - i - 1;
    alternatives.push(`${digits.slice(0, i)}${digit}${rest > 0 ? `\\d{${rest}}` : ""}`);
  }
  alternatives.push(digits);
  return `0*(?:${alternatives.join("|")})`;
}

/** `DURATION_PATTERN` limited to durations of at most `maxMs`. */
export function durationPatternUpTo(maxMs: number): RegExp {
  const units = Object.entries(DURATION_UNITS).map(
    ([unit, ms]) => `${upToPattern(Math.floor(maxMs / ms))}${unit}`,
  );
  return new RegExp(`^(?:${units.join("|")})$`);
}

/** A duration in milliseconds, written as `"90s"` or a number of milliseconds. With `max`, the
 * published JSON Schema refuses a longer one too, in both forms. */
export function duration(options: { max?: number } = {}) {
  const { max } = options;
  const string =
    max === undefined
      ? z.string().regex(DURATION_PATTERN, 'a duration such as "90s", "10m", "1h", "30d"')
      : z.string().regex(durationPatternUpTo(max), `a duration of at most ${formatDuration(max)}`);
  const int = z.int().nonnegative();
  return z
    .union([string, max === undefined ? int : int.max(max, `at most ${formatDuration(max)}`)])
    .transform((value) => (typeof value === "number" ? value : (parseDuration(value) as number)))
    .meta({ [FORMAT_KEY]: "duration" });
}

/** A size in bytes, written as `"32MiB"` or a number of bytes. With `min`, a smaller one is
 * refused, and the published JSON Schema refuses a smaller number too (it cannot compare a
 * size written with a unit). A size past 2^53 bytes is refused in either form. */
export function bytes(options: { min?: number } = {}) {
  const { min = 0 } = options;
  const floor = `must be at least ${formatBytes(min)}`;
  return z
    .union([
      z.string().regex(BYTES_PATTERN, 'a size such as "512KiB", "32MiB", "1GiB"'),
      z.int().min(min, floor),
    ])
    .transform((value) => (typeof value === "number" ? value : (parseBytes(value) as number)))
    .refine((n) => Number.isSafeInteger(n), "too large")
    .refine((n) => n >= min, floor)
    .meta({ [FORMAT_KEY]: "bytes" });
}
