/** What reading Devin's ACP messages takes: its objects, their `_meta`, and their strings. */

import { isJsonObject } from "@seshi/kit";

export type Json = Record<string, unknown>;

export { isJsonObject as isObject };

export const meta = (v: Json): Json => (isJsonObject(v._meta) ? v._meta : {});

/** A non-empty string, else undefined. */
export const str = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v : undefined;
