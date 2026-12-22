import { maskedEntry, maskedUrls } from "@seshi/model/exclude";
import type { Loaded } from "./load";
import { formatPath, type Origin, type PathSegment } from "./origins";
import { describeSecret, Secret } from "./secret";
import { formatOf, isPlainObject, type JsonSchema, nodeAt } from "./shape";
import { formatBytes, formatDuration } from "./units";

export interface ConfigEntry {
  path: PathSegment[];
  name: string;
  value: unknown;
  origin: Origin;
}

/** The lists of repositories, which may be written without a scheme (`token@github.com/acme`). */
const REPOSITORIES = new Set([
  "capture.remotes",
  "capture.exclude",
  "capture.redact_tool_calls",
  "review.policies.repos",
]);

/** A value as shown: a secret as where it comes from, a URL or a repository without the
 * credential written into it, a duration or a size in units. */
function display(value: unknown, path: PathSegment[], node: JsonSchema | undefined): unknown {
  if (value instanceof Secret) {
    const where = describeSecret(value);
    return where === "literal" ? "<secret>" : `<secret: ${where.replace(/^from /, "")}>`;
  }
  if (typeof value === "string") {
    const setting = path.filter((segment) => typeof segment === "string").join(".");
    return REPOSITORIES.has(setting) ? maskedEntry(value) : maskedUrls(value);
  }
  if (Array.isArray(value)) return value.map((item) => display(item, path, undefined));
  if (typeof value === "number") {
    const format = formatOf(node);
    if (format === "duration") return formatDuration(value);
    if (format === "bytes") return formatBytes(value);
  }
  return value;
}

export function configEntries<T>(loaded: Loaded<T>): ConfigEntry[] {
  const entries: ConfigEntry[] = [];
  const root = loaded.config as unknown;
  const idAt = (prefix: readonly PathSegment[]) => {
    let value: unknown = root;
    for (const segment of prefix) value = (value as Record<string | number, unknown>)?.[segment];
    return isPlainObject(value) && typeof value.id === "string" ? value.id : undefined;
  };
  const visit = (value: unknown, path: PathSegment[]): void => {
    if (value === undefined) return;
    const listOfTables =
      Array.isArray(value) && value.length > 0 && value.every((v) => isPlainObject(v));
    const table = isPlainObject(value) && !(value instanceof Secret);
    if ((table && Object.keys(value).length > 0) || listOfTables) {
      if (Array.isArray(value)) {
        value.forEach((item, i) => {
          visit(item, [...path, i]);
        });
      } else for (const [key, child] of Object.entries(value)) visit(child, [...path, key]);
      return;
    }
    entries.push({
      path,
      name: formatPath(path, idAt),
      value: display(value, path, nodeAt(loaded.shape, root, path)),
      origin: loaded.origins.get(path),
    });
  };
  visit(root, []);
  return entries;
}

export function displayTree<T>(loaded: Loaded<T>): unknown {
  const tree: Record<string, unknown> = {};
  for (const entry of configEntries(loaded)) {
    let cursor: Record<string | number, unknown> = tree;
    entry.path.forEach((segment, i) => {
      if (i === entry.path.length - 1) {
        cursor[segment] = entry.value;
        return;
      }
      const next = entry.path[i + 1];
      cursor[segment] ??= typeof next === "number" ? [] : {};
      cursor = cursor[segment] as Record<string | number, unknown>;
    });
  }
  return tree;
}
