import * as z from "zod";

export type SecretRef =
  | { kind: "literal"; value: string }
  | { kind: "env"; name: string }
  | { kind: "file"; path: string }
  | { kind: "stored"; name: string };

export interface SecretSources {
  env: Record<string, string | undefined>;
  readFile(path: string): string;
  /** The review keys the admin API stored in the bucket (`runtime/review-keys/`), unsealed, by
   * name; absent where no runtime config is read (a laptop, or `runtime_config = "file"`). */
  stored?: Readonly<Record<string, string>>;
  /** Stored keys that could not be unsealed, by name: why. */
  storedProblems?: Readonly<Record<string, string>>;
}

/** What a stored review key may be named: what `PUT /v1/admin/review/keys/<name>` takes. */
export const STORED_KEY_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

const MASK = "[secret]";

export class Secret {
  #value: string | undefined;

  constructor(readonly ref: SecretRef) {
    if (ref.kind === "literal") this.#value = ref.value;
  }

  static of(value: string): Secret {
    return new Secret({ kind: "literal", value });
  }

  get resolved(): boolean {
    return this.#value !== undefined;
  }

  resolve(sources: SecretSources): void {
    const { ref } = this;
    if (ref.kind === "literal") return;
    if (ref.kind === "stored") {
      if (sources.stored === undefined) {
        throw new Error(
          `the stored key ${ref.name} is read only from the bucket's runtime config (server.runtime_config = "store")`,
        );
      }
      const value = Object.hasOwn(sources.stored, ref.name) ? sources.stored[ref.name] : undefined;
      const problems = sources.storedProblems;
      const problem =
        problems && Object.hasOwn(problems, ref.name) ? problems[ref.name] : undefined;
      if ((value === undefined || value === "") && problem !== undefined) {
        throw new Error(`the stored key ${ref.name} could not be unsealed: ${problem}`);
      }
      if (value === undefined || value === "") {
        throw new Error(
          `no stored key named ${ref.name} (PUT /v1/admin/review/keys/${ref.name} stores one)`,
        );
      }
      this.#value = value;
      return;
    }
    if (ref.kind === "env") {
      const value = sources.env[ref.name];
      if (value === undefined || value === "") {
        throw new Error(`environment variable ${ref.name} is not set`);
      }
      this.#value = value;
      return;
    }
    let text: string;
    try {
      text = sources.readFile(ref.path);
    } catch (err) {
      throw new Error(`cannot read ${ref.path}: ${err instanceof Error ? err.message : err}`);
    }
    const value = text.replace(/\r?\n$/, "");
    if (value === "") throw new Error(`${ref.path} is empty`);
    this.#value = value;
  }

  reveal(): string {
    if (this.#value === undefined) {
      throw new Error(`secret ${describeSecret(this)} was not resolved`);
    }
    return this.#value;
  }

  toString(): string {
    return MASK;
  }

  toJSON(): string {
    return MASK;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return MASK;
  }
}

export function describeSecret(secret: Secret): string {
  const { ref } = secret;
  if (ref.kind === "env") return `from env ${ref.name}`;
  if (ref.kind === "file") return `from file ${ref.path}`;
  if (ref.kind === "stored") return `stored key ${ref.name}`;
  return "literal";
}

export const SECRET_KEY = "x-seshi-secret";

const SECRET_FORMS = [
  z.string().min(1),
  z.strictObject({ env: z.string().min(1).describe("the environment variable to read") }),
  z.strictObject({ file: z.string().min(1).describe("the file to read") }),
] as const;

const STORED_FORM = z.strictObject({
  stored: z
    .string()
    .regex(STORED_KEY_NAME)
    .describe("a review key stored with the admin API (runtime_config = store)"),
});

function toSecret(value: string | { env: string } | { file: string } | { stored: string }) {
  return new Secret(
    typeof value === "string"
      ? { kind: "literal", value }
      : "env" in value
        ? { kind: "env", name: value.env }
        : "file" in value
          ? { kind: "file", path: value.file }
          : { kind: "stored", name: value.stored },
  );
}

/** A secret field: a literal, `{ env }` or `{ file }`. */
export function secret() {
  return z
    .union(SECRET_FORMS)
    .transform(toSecret)
    .meta({
      [SECRET_KEY]: true,
      description: 'a secret: a literal, { env = "NAME" } or { file = "/path" }',
    });
}

/** A review step's provider key: a secret, or `{ stored }`, a key the admin API stored in the
 * bucket. Only here: the one secret of a section the runtime config sets. */
export function reviewSecret() {
  return z
    .union([...SECRET_FORMS, STORED_FORM])
    .transform(toSecret)
    .meta({
      [SECRET_KEY]: true,
      description:
        'a secret: a literal, { env = "NAME" }, { file = "/path" } or, on a server whose runtime config is in the bucket, { stored = "name" }',
    });
}
