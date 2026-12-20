/** What reading Devin's ACP messages takes: its objects, their `_meta`, and their strings. */

import { isJsonObject } from "@seshi/kit";

export type Json = Record<string, unknown>;

export { isJsonObject as isObject };

export const meta = (v: Json): Json => (isJsonObject(v._meta) ? v._meta : {});

/** A non-empty string, else undefined. */
export const str = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v : undefined;

/** A short, stable fingerprint of `text` (FNV-1a), for telling apart what a key would not. */
export const fingerprint = (text: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
};
