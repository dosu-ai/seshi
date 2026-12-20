import type {
  PlainValue,
  SpanAttribute,
  SpanAttributes,
  SpanPart,
  SpanValue,
  SpanView,
  TokenUsage,
} from "@seshi/model";

export type Plain = PlainValue;

export function plainValue(value: SpanValue | undefined): Plain {
  if (value === undefined || value === null || typeof value !== "object") return null;
  if ("stringValue" in value) return value.stringValue;
  if ("boolValue" in value) return value.boolValue;
  if ("intValue" in value) {
    const n = typeof value.intValue === "number" ? value.intValue : Number(value.intValue);
    return Number.isSafeInteger(n) ? n : String(value.intValue);
  }
  if ("doubleValue" in value) return value.doubleValue;
  if ("bytesValue" in value) return value.bytesValue;
  if ("arrayValue" in value) return (value.arrayValue?.values ?? []).map(plainValue);
  if ("kvlistValue" in value) {
    const out: { [key: string]: Plain } = {};
    for (const kv of value.kvlistValue?.values ?? []) out[kv.key] = plainValue(kv.value);
    return out;
  }
  return null;
}

export class Attributes implements SpanAttributes {
  private readonly values = new Map<string, Plain>();

  constructor(...lists: (readonly SpanAttribute[] | undefined)[]) {
    for (const list of lists) {
      for (const kv of list ?? []) {
        if (typeof kv?.key === "string") this.values.set(kv.key, plainValue(kv.value));
      }
    }
  }

  has(key: string): boolean {
    const value = this.values.get(key);
    return value !== undefined && value !== null && value !== "";
  }

  get(key: string): Plain | undefined {
    return this.values.get(key);
  }

  string(key: string): string | undefined {
    const value = this.values.get(key);
    if (typeof value === "string") return value === "" ? undefined : value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    return undefined;
  }

  first(...keys: string[]): string | undefined {
    for (const key of keys) {
      const value = this.string(key);
      if (value !== undefined) return value;
    }
    return undefined;
  }

  count(...keys: string[]): number | undefined {
    for (const key of keys) {
      const value = this.values.get(key);
      const n = typeof value === "string" ? Number(value) : value;
      if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) return n;
    }
    return undefined;
  }

  number(key: string): number | undefined {
    const value = this.values.get(key);
    const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
    return typeof n === "number" && Number.isFinite(n) ? n : undefined;
  }

  boolean(key: string): boolean | undefined {
    const value = this.values.get(key);
    if (typeof value === "boolean") return value;
    if (value === "true") return true;
    if (value === "false") return false;
    return undefined;
  }

  strings(key: string): string[] {
    const value = this.values.get(key);
    if (typeof value === "string") return value === "" ? [] : [value];
    if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
    return [];
  }

  keysWith(prefix: string): string[] {
    return [...this.values.keys()].filter((key) => key.startsWith(prefix));
  }
}

const NANOS_PER_MS = 1_000_000n;

export function isoFromNanos(nanos: string | number | undefined): string | undefined {
  if (nanos === undefined || nanos === null) return undefined;
  let ms: number;
  try {
    const big = typeof nanos === "number" ? BigInt(Math.trunc(nanos)) : BigInt(nanos);
    if (big <= 0n) return undefined;
    ms = Number(big / NANOS_PER_MS);
  } catch {
    return undefined;
  }
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Shift a part's start back by its duration: an event is logged when the thing ends. */
export function lasted(part: SpanPart, ms: number | undefined): SpanPart {
  if (ms === undefined || ms <= 0 || !part.start_unix_nano) return part;
  const end = BigInt(part.start_unix_nano);
  const start = end - BigInt(Math.round(ms * 1_000_000));
  if (start <= 0n) return part;
  return {
    ...part,
    started_at: isoFromNanos(start.toString()) ?? part.started_at,
    start_unix_nano: start.toString(),
    ended_at: part.ended_at ?? part.started_at,
    end_unix_nano: part.end_unix_nano ?? part.start_unix_nano,
  };
}

/** An attribute of the span or event, else of its resource: a producer may set the standard
 * attributes on each record, and a collector may move them to the resource. */
export function viewAttr(view: SpanView, key: string): string | undefined {
  return view.attributes.string(key) ?? view.resource.string(key);
}

/** The value, unless it is missing or only whitespace. */
export function nonBlank(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === "" ? undefined : value;
}

/** For a producer that counts input as Anthropic's API does, without the cache reads and
 * writes: the `otlp-genai` format counts them inside `input_tokens`, as the GenAI conventions
 * do, and cost is worked out that way (`inputHoldsCache`). So they are added in. */
export function withCacheInInput(usage: TokenUsage): TokenUsage {
  if (usage.input_tokens === undefined) return usage;
  return {
    ...usage,
    input_tokens:
      usage.input_tokens +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0),
  };
}

/** Name the model and agent version on a part that carries a message or a model request. */
export function withMeta(
  part: SpanPart,
  model: string | undefined,
  version: string | undefined,
): SpanPart {
  if (!(model || version) || !(part.input || part.output || part.llm_call)) return part;
  return {
    ...part,
    meta: {
      ...part.meta,
      ...(model ? { model } : {}),
      ...(version ? { agent_version: version } : {}),
    },
  };
}

export function durationMs(
  start: string | number | undefined,
  end: string | number | undefined,
): number | undefined {
  if (start === undefined || end === undefined) return undefined;
  try {
    const diff = BigInt(end) - BigInt(start);
    if (diff < 0n) return undefined;
    return Number(diff) / 1_000_000;
  } catch {
    return undefined;
  }
}

export function compareNanos(a: string | undefined, b: string | undefined): number {
  const x = a ?? "0";
  const y = b ?? "0";
  if (x.length !== y.length) return x.length - y.length;
  return x < y ? -1 : x > y ? 1 : 0;
}
