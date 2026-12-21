import { PurgeIncompleteError } from "@seshi/pipeline";
import { type AccessDenied, accessDeniedIn, storeUnsupportedIn } from "@seshi/store";
import { EXIT } from "../cli/exit";
import { Refused } from "../cli/failures";

/** The message a request the bucket refused becomes (F11.4): the bucket's permissions are the
 * only roles, so it says which kind of key the request takes. A refusal whose missing-object
 * check failed also says so, and why. */
export function refusedMessage(denied: AccessDenied, owner?: string): string {
  const message = refusalText(denied, owner);
  return denied.unsettled === undefined
    ? message
    : `${message} (or the object is missing: checking which failed: ${denied.unsettled})`;
}

function refusalText(denied: AccessDenied, owner?: string): string {
  const { key, operation, provider } = denied;
  if (operation === "list_versions") {
    if (provider === "aws-s3") {
      return `this key can't list object versions for ${key || "/"}: --purge needs s3:ListBucketVersions (use an admin key)`;
    }
    return `the store refused version listing for ${key || "/"}: --purge needs a key that can list object versions (use an admin key)`;
  }
  if (operation === "delete_version") {
    if (provider === "aws-s3") {
      return `this key can't delete object versions for ${key || "/"}: --purge needs s3:DeleteObjectVersion (use an admin key)`;
    }
    return `the store refused version deletion for ${key || "/"}: --purge needs a key that can delete object versions (use an admin key)`;
  }
  const reading = operation === "read" || operation === "list" || operation === "stat";
  const folder = /^owners\/([^/]+)\//.exec(key)?.[1];
  if (folder !== undefined && owner !== undefined && folder !== owner) {
    return reading
      ? `this key can't read owners/${folder}/…: it can read only its own owner's folder`
      : `this key can't change owners/${folder}/…: that takes a key that can write every owner's folder`;
  }
  if (folder !== undefined && folder === owner) {
    return `this key can't ${reading ? "read" : "write"} its own folder owners/${folder}/: check the key's permissions, and that serverless.owner matches the folder it may write`;
  }
  if (!reading && (key.startsWith("config/") || key === "seshi.json")) {
    return `this key can't write ${key}: that takes a key that can write the bucket's shared settings`;
  }
  return `the bucket refused this key: ${operation} ${key || "/"}; check the key's permissions`;
}

/** `Refused` for a `PurgeIncompleteError`, `AccessDenied`, or `StoreUnsupported` anywhere in
 * `err`; `err` otherwise. */
export function refusalOf(err: unknown, owner?: string): unknown {
  if (err instanceof PurgeIncompleteError) {
    const p = err.partial;
    if (err.reason === "access_denied") {
      const denied = accessDeniedIn(err);
      const base = denied ? refusedMessage(denied, owner) : err.message;
      const keysHint =
        p.remaining_keys.length > 0 ? ` (${p.remaining_keys.slice(0, 3).join(", ")})` : "";
      const remainingText =
        p.versions_remaining === null
          ? `remaining versions are unknown (verification failed)${keysHint}`
          : `${p.versions_remaining} version(s) remain${keysHint}`;
      const summary = p.tombstoned
        ? `The session is already tombstoned (deleted for readers): ${p.removed} object(s) and ${p.versions_removed} version(s) erased, ${remainingText}. Run sessions rm --purge again with an admin key to finish.`
        : `${p.removed} object(s) and ${p.versions_removed} version(s) erased, ${remainingText}. Run sessions rm --purge again with an admin key to finish.`;
      return new Refused(EXIT.auth, "access_denied", `${base}. ${summary}`, { partial: p });
    }
    const exit =
      err.reason === "concurrent_writes"
        ? EXIT.conflict
        : err.reason === "unconfirmed_delete"
          ? EXIT.failure
          : EXIT.unavailable;
    return new Refused(exit, "purge_incomplete", err.message, { partial: p });
  }
  const denied = accessDeniedIn(err);
  if (denied) return new Refused(EXIT.auth, "access_denied", refusedMessage(denied, owner));
  const unsupported = storeUnsupportedIn(err);
  if (unsupported) return new Refused(EXIT.config, "store_unsupported", unsupported.message);
  return err;
}
