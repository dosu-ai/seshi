const REDACTION_MARKER = "[redacted:";

type RedactionCounts = Record<string, number>;

export const BUILTIN_SECRET_KINDS: readonly string[] = [
  "private-key",
  "url-credentials",
  "aws-secret",
  "seshi-token",
  "aws-access-key",
  "quoted-secret",
  "bearer-token",
  "jwt",
  "credential",
  "github-token",
  "gitlab-token",
  "stripe-key",
  "user-key",
  "anthropic-key",
  "openai-key",
  "groq-key",
  "xai-key",
  "huggingface-token",
  "npm-token",
  "slack-token",
  "google-api-key",
  "pulumi-token",
  "supabase-token",
  "provider-token",
  "prefixed-token",
  "entropy",
];

export interface RedactionResult {
  text: string;
  count: number;
  counts: RedactionCounts;
}

const awsAccessKeyRE = /A(?:KIA|SIA)[0-9A-Z]{16}/g;
// A key name starts a word, or follows an escaped line break: in a JSONL transcript (and in a
// tool call's JSON `args`) every newline inside a string is the two characters `\n`, so an env
// var at the start of a line reads `\nAWS_SECRET_ACCESS_KEY=` and `\b` sees `n` glued to `A`.
const keyStart = String.raw`(?<![A-Za-z0-9_])|(?<=\\[nrt])`;
const awsSecretRE = new RegExp(
  String.raw`(?:${keyStart})(aws[_-]?secret[_-]?access[_-]?key)(\\*['"]?\s*[:=]\s*)(\\*['"]?)([A-Za-z0-9/+=_-]{32,})((?:\\*['"])?)`,
  "gi",
);
// Matches keys embedded in larger identifiers; the `\\*` runs tolerate the escaped-JSON
// quotes (`api_key\":`) that agents paste constantly.
const genericKVRE = new RegExp(
  String.raw`(?:${keyStart})([\w.-]{0,64}?(?:api[_-]?key|secret|token|passwd|password|authorization))(\\*['"]?\s*[:=]\s*)(\\*['"]?)([A-Za-z0-9/+=._-]{16,})((?:\\*['"])?)`,
  "gi",
);
// OAuth session tokens can be shorter than genericKVRE's 16-character floor
// (Supabase refresh tokens are 12), so a key that names an access, refresh, or id token needs
// only 8 (`"refresh_token": "abc123def456"`).
const authTokenKVRE = new RegExp(
  String.raw`(?:${keyStart})([\w.-]{0,64}?(?:access|refresh|id)[_-]?token)(\\*['"]?\s*[:=]\s*)(\\*['"]?)([A-Za-z0-9/+=._-]{8,})((?:\\*['"])?)`,
  "gi",
);
const envKeyRE = new RegExp(
  String.raw`(?:${keyStart})([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_KEY(?:_ID)?)(\\*['"]?\s*[:=]\s*)(\\*['"]?)([A-Za-z0-9/+=._-]{16,})((?:\\*['"])?)`,
  "g",
);
const genericKVIntlRE =
  /(парол[ьяею]|токен[ауы]?|секрет[ауы]?|ключ[аеиуом]?|contraseña|senha|passwort|密码|密碼|パスワード|비밀번호)(\\*['"]?\s*[:=]\s*)(\\*['"]?)([A-Za-z0-9/+=._-]{16,})((?:\\*['"])?)/gi;
// `[ \t]*(?::[ \t]*)?`, not `[ \t]*:?[ \t]*`: with the colon optional, JavaScript's backtracking
// engine splits a long run of blanks every way before failing (a label and 240k tabs: 54 s).
const labeledLineRE =
  /((?:^|\n|\\n)[ \t]*(?:secret[ _-]?access[ _-]?key|access[ _-]?key[ _-]?id|secret[ _-]?key|api[ _-]?key|token[ _-]?value|access[ _-]?token|client[ _-]?secret|password|secret|token)[ \t]*(?::[ \t]*)?(?:\n|\\n)+[ \t]*)([A-Za-z0-9/+=._-]{16,})(?=[ \t]*(?:\n|\\n|$|["']))/gi;
const bearerRE = /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{16,})/gi;
const quotedSecretRE =
  /\b(password|passwd|pwd|secret|token|api[_-]?key)(\s+(?:is\s+|was\s+|for\s+)?)(\\*["'`])([^"'`\n]{6,80})(\\*["'`])/gi;
const pemPrivateRE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY[A-Z0-9 ]*-----/g;
const seshiTokenRE = /(?<![A-Za-z0-9_-])seshi_[0-9a-f]{20}_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g;
const providerRE =
  /\b(?:(gh[opsur]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|sk_user_[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9]{20,}|xai-[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{30,}|xox[bpcs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|pul-[0-9a-f]{40}|sbp_[0-9a-f]{40})\b|sk-)/g;
// The glued start is bounded to 8 characters: unbounded, JavaScript's backtracking regex engine
// rescans a long base64url run from every `eyJ` inside it, which is quadratic.
const jwtRE =
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b|(?<=(?:^|[^A-Za-z0-9_-])[A-Za-z0-9_-]{1,8})eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g;

const labelHints = ["key", "secret", "token", "password"];
const kvHints = [
  "key",
  "secret",
  "token",
  "passw",
  "authorization",
  "пароль",
  "парол",
  "токен",
  "секрет",
  "ключ",
  "contraseña",
  "senha",
  "mot de passe",
  "passwort",
  "密码",
  "密碼",
  "パスワード",
  "비밀번호",
];

const providerHints = [
  "ghp_",
  "gho_",
  "ghs_",
  "ghu_",
  "ghr_",
  "github_pat_",
  "glpat-",
  "sk_",
  "rk_",
  "sk-",
  "gsk_",
  "xai-",
  "hf_",
  "npm_",
  "xox",
  "AIza",
  "pul-",
  "sbp_",
];

const charCode = (char: string) => char.charCodeAt(0);
const LOWER_A = charCode("a");
const LOWER_Z = charCode("z");
const UPPER_A = charCode("A");
const UPPER_Z = charCode("Z");
const DIGIT_0 = charCode("0");
const DIGIT_9 = charCode("9");
const UNDERSCORE = charCode("_");
const HYPHEN = charCode("-");
const DOT = charCode(".");
const PLUS = charCode("+");
const SLASH = charCode("/");
const COLON = charCode(":");
const AT_SIGN = charCode("@");
const BACKSLASH = charCode("\\");
const LOWER_U = charCode("u");

const isLetter = (code: number) =>
  (code >= LOWER_A && code <= LOWER_Z) || (code >= UPPER_A && code <= UPPER_Z);
const isAlnum = (code: number) => isLetter(code) || (code >= DIGIT_0 && code <= DIGIT_9);

function isWordChar(code: number): boolean {
  return isAlnum(code) || code === UNDERSCORE || code === HYPHEN || code === DOT;
}

function isSpaceChar(c: string): boolean {
  return c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v";
}

function kvAssignmentNearby(lower: string): boolean {
  for (const hint of kvHints) {
    let at = 0;
    for (;;) {
      const i = lower.indexOf(hint, at);
      if (i < 0) break;
      if (assignmentFollows(lower, i + hint.length)) return true;
      at = i + 1;
    }
  }
  return false;
}

function assignmentFollows(s: string, start: number): boolean {
  let i = start;
  while (i < s.length && (isWordChar(s.charCodeAt(i)) || s.charCodeAt(i) >= 0x80)) i++;
  while (i < s.length && (isSpaceChar(s[i]) || s[i] === "'" || s[i] === '"' || s[i] === "\\")) i++;
  return i < s.length && (s[i] === ":" || s[i] === "=");
}

function containsAny(s: string, hints: readonly string[]): boolean {
  return hints.some((h) => s.includes(h));
}

function add(counts: RedactionCounts, kind: string, n: number): void {
  if (n > 0) counts[kind] = (counts[kind] ?? 0) + n;
}

function replaceWhole(s: string, re: RegExp, kind: string, counts: RedactionCounts): string {
  let n = 0;
  const out = s.replace(re, () => {
    n += 1;
    return `${REDACTION_MARKER}${kind}]`;
  });
  add(counts, kind, n);
  return out;
}

function replaceSubmatch(
  s: string,
  re: RegExp,
  kind: string,
  counts: RedactionCounts,
  repl: (groups: string[]) => string,
): string {
  let n = 0;
  const out = s.replace(re, (...args) => {
    // args = [match, ...captures, offset, whole string]
    const groups = args.slice(0, -2) as string[];
    const next = repl(groups);
    if (next !== groups[0]) n += 1;
    return next;
  });
  add(counts, kind, n);
  return out;
}

const isTokenChar = (code: number) => isAlnum(code) || code === UNDERSCORE || code === HYPHEN;
/** What `\b` counts as a word character (no `u` flag): `[A-Za-z0-9_]`. */
const isRegexWord = (code: number) => isAlnum(code) || code === UNDERSCORE;

// Hand-written: as `sk-[A-Za-z0-9_-]*[A-Za-z0-9]{20,}\b`, JavaScript's backtracking engine rescans
// the token run from every split of it, quadratic on a long run that does not end in a key.
function skKeyEnd(s: string, at: number): { runEnd: number; keyEnd: number } {
  let keyEnd = -1;
  let alnum = 0;
  let i = at + 3;
  for (; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (!isTokenChar(code)) break;
    if (code === 45) {
      if (alnum >= 20) keyEnd = i;
      alnum = 0;
    } else {
      alnum = isAlnum(code) ? alnum + 1 : 0;
    }
  }
  if (alnum >= 20) keyEnd = i;
  return { runEnd: i, keyEnd };
}

/** Where the provider token `m` found at `at` ends, or -1 if it is only a bare `sk-` with no key
 * after it. `run` caches the last `sk-` run scanned, so a long run is walked once. */
function providerEnd(
  s: string,
  m: RegExpExecArray,
  run: { runEnd: number; keyEnd: number },
): { end: number; run: { runEnd: number; keyEnd: number } } {
  const at = m.index;
  if (m[1] !== undefined) return { end: at + m[0].length, run };
  const next = at >= run.runEnd ? skKeyEnd(s, at) : run;
  return { end: next.keyEnd > at + 3 ? next.keyEnd : -1, run: next };
}

function replaceProvider(s: string, counts: RedactionCounts, off: Off): string {
  let out = "";
  let last = 0;
  let run = { runEnd: -1, keyEnd: -1 };
  const re = new RegExp(providerRE.source, "g");
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const at = m.index;
    const found = providerEnd(s, m, run);
    run = found.run;
    const end = found.end;
    if (end < 0) {
      re.lastIndex = at + 1;
      continue;
    }
    if (m[1] === undefined) re.lastIndex = end;
    const kind = providerKind(s.slice(at, end));
    if (off?.has(kind)) continue;
    add(counts, kind, 1);
    out += `${s.slice(last, at)}${REDACTION_MARKER}${kind}]`;
    last = end;
  }
  return last === 0 ? s : out + s.slice(last);
}

const isSchemeChar = (code: number) =>
  isAlnum(code) || code === PLUS || code === DOT || code === HYPHEN;
const isRegexSpace = (code: number) =>
  (code >= 9 && code <= 13) ||
  code === 32 ||
  code === 0xa0 ||
  code === 0x1680 ||
  (code >= 0x2000 && code <= 0x200a) ||
  code === 0x2028 ||
  code === 0x2029 ||
  code === 0x202f ||
  code === 0x205f ||
  code === 0x3000 ||
  code === 0xfeff;

// Hand-written: as `\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s/@:]*):([^\s]+)@([^\s]+)`, JavaScript's
// backtracking engine rescans a run without whitespace from every `://` in it: quadratic.
function replaceConnUrls(s: string, counts: RedactionCounts): string {
  let out = "";
  let last = 0;
  let n = 0;
  let runEnd = -1;
  let lastAt = -1;
  let from = 0;
  for (let c = s.indexOf("://", from); c >= 0; c = s.indexOf("://", from)) {
    from = c + 3;
    let b = c;
    while (b > last && isSchemeChar(s.charCodeAt(b - 1))) b--;
    let start = -1;
    for (let i = b; i < c; i++) {
      if (isLetter(s.charCodeAt(i)) && (i === 0 || !isRegexWord(s.charCodeAt(i - 1)))) {
        start = i;
        break;
      }
    }
    if (start < 0) continue;
    let user = c + 3;
    for (; user < s.length; user++) {
      const code = s.charCodeAt(user);
      if (code === SLASH || code === AT_SIGN || code === COLON || isRegexSpace(code)) break;
    }
    if (s.charCodeAt(user) !== COLON) continue;
    const pass = user + 1;
    if (pass >= runEnd) {
      let at = -1;
      let before = -1;
      let i = pass;
      for (; i < s.length && !isRegexSpace(s.charCodeAt(i)); i++) {
        if (s.charCodeAt(i) === AT_SIGN) {
          before = at;
          at = i;
        }
      }
      runEnd = i;
      lastAt = at === runEnd - 1 ? before : at;
    }
    if (lastAt < pass + 1) continue;
    const whole = s.slice(start, runEnd);
    const next = `${s.slice(start, user)}:[redacted:url-credentials]@${s.slice(lastAt + 1, runEnd)}`;
    if (next !== whole) n += 1;
    out += s.slice(last, start) + next;
    last = runEnd;
    from = runEnd;
  }
  add(counts, "url-credentials", n);
  return last === 0 ? s : out + s.slice(last);
}

function providerKind(v: string): string {
  if (/^(gh[opsur]_|github_pat_)/.test(v)) return "github-token";
  if (/^(?:sk|rk)_(?:live|test)_/.test(v)) return "stripe-key";
  if (v.startsWith("sk_user_")) return "user-key";
  if (v.startsWith("sk-ant-")) return "anthropic-key";
  if (v.startsWith("sk-")) return "openai-key";
  if (v.startsWith("gsk_")) return "groq-key";
  if (v.startsWith("xai-")) return "xai-key";
  if (v.startsWith("hf_")) return "huggingface-token";
  if (v.startsWith("glpat-")) return "gitlab-token";
  if (v.startsWith("npm_")) return "npm-token";
  if (/^xox[bpcs]-/.test(v)) return "slack-token";
  if (v.startsWith("AIza")) return "google-api-key";
  if (v.startsWith("pul-")) return "pulumi-token";
  if (v.startsWith("sbp_")) return "supabase-token";
  return "provider-token";
}

type Off = ReadonlySet<string> | undefined;

export function redactSecrets(text: string, off?: ReadonlySet<string>): RedactionResult {
  const counts: RedactionCounts = {};
  if (text === "") return { text, count: 0, counts };
  let s = text;
  const lower = s.toLowerCase();
  const on = (kind: string) => !off?.has(kind);

  if (on("private-key") && s.includes("-----BEGIN")) {
    s = replaceWhole(s, pemPrivateRE, "private-key", counts);
  }
  if (on("url-credentials") && s.includes("://")) {
    s = replaceConnUrls(s, counts);
  }
  if (on("aws-secret") && lower.includes("aws")) {
    s = replaceSubmatch(
      s,
      awsSecretRE,
      "aws-secret",
      counts,
      (m) => `${m[1]}${m[2]}${m[3]}[redacted:aws-secret]${m[5]}`,
    );
  }
  if (on("seshi-token") && s.includes("seshi_")) {
    s = replaceWhole(s, seshiTokenRE, "seshi-token", counts);
  }
  if (on("aws-access-key") && (s.includes("AKIA") || s.includes("ASIA"))) {
    s = replaceWhole(s, awsAccessKeyRE, "aws-access-key", counts);
  }
  if (
    on("quoted-secret") &&
    (lower.includes("password") ||
      lower.includes("passwd") ||
      lower.includes("pwd") ||
      lower.includes("secret") ||
      lower.includes("token") ||
      lower.includes("api key") ||
      lower.includes("api_key") ||
      lower.includes("apikey"))
  ) {
    s = replaceSubmatch(
      s,
      quotedSecretRE,
      "quoted-secret",
      counts,
      (m) => `${m[1]}${m[2]}${m[3]}[redacted:quoted-secret]${m[5]}`,
    );
  }
  if (on("bearer-token") && (lower.includes("bearer") || lower.includes("basic "))) {
    s = replaceSubmatch(
      s,
      bearerRE,
      "bearer-token",
      counts,
      (m) => `${m[1]}${m[2]}[redacted:bearer-token]`,
    );
  }
  if (on("jwt") && s.includes("eyJ")) {
    s = replaceWhole(s, jwtRE, "jwt", counts);
  }
  if (on("credential") && containsAny(lower, labelHints)) {
    s = replaceSubmatch(
      s,
      labeledLineRE,
      "credential",
      counts,
      (m) => `${m[1]}[redacted:credential]`,
    );
  }
  if (on("credential") && kvAssignmentNearby(lower)) {
    // m[5], what follows the value, is kept even when no quote opened it: an unquoted value's
    // closing quote belongs to an outer string (`-H "X-Api-Key: <key>"`).
    const kvRepl = (m: string[]) => `${m[1]}${m[2]}${m[3]}[redacted:credential]${m[5]}`;
    s = replaceSubmatch(s, genericKVRE, "credential", counts, kvRepl);
    s = replaceSubmatch(s, authTokenKVRE, "credential", counts, kvRepl);
    s = replaceSubmatch(s, envKeyRE, "credential", counts, kvRepl);
    s = replaceSubmatch(s, genericKVIntlRE, "credential", counts, kvRepl);
  }
  if (containsAny(s, providerHints)) {
    s = replaceProvider(s, counts, off);
  }
  if (on("prefixed-token")) s = redactPrefixedTokens(s, counts);
  if (on("entropy")) s = redactEntropy(s, counts);

  let count = 0;
  for (const n of Object.values(counts)) count += n;
  return { text: s, count, counts };
}

// --- Prefixed tokens: `vendor_<random>` keys from providers no rule names. ---
//
// Most API keys today are a short lowercase vendor prefix, sometimes a second segment, and a long
// random tail (`keen_…`, `acme_live_…`, `tok-…`). The provider pattern above names the common
// vendors; this catches the rest wherever they appear, mid-sentence included, by the shape of the
// tail: random-looking, not a word, CamelCase identifier, hash or timestamp.

const prefixedMinTail = 20;
const prefixedMaxPrefix = 12;
const prefixedMaxMiddle = 10;
// Prefixes of ids that look like keys but are not secrets, and that transcripts carry constantly:
// tool-call, message, request and completion ids, and lockfile integrity hashes.
const prefixedSkip = new Set([
  "toolu",
  "srvtoolu",
  "msg",
  "req",
  "chatcmpl",
  "call",
  "resp",
  "run",
  "evt",
  "file",
  "asst",
  "thread",
  "batch",
  "sha1",
  "sha256",
  "sha384",
  "sha512",
]);

const isLowerAlnum = (code: number) =>
  (code >= LOWER_A && code <= LOWER_Z) || (code >= DIGIT_0 && code <= DIGIT_9);
/** A run touching `+` is a piece of a base64 blob. A `/` is not evidence: a run holding `_` or
 * `-` is never standard base64, and `/` is what separates a URL's path segments
 * (`…/hooks/acme_<random>/events`). */
const continuesBase64 = (s: string, start: number, end: number) =>
  s.charCodeAt(start - 1) === PLUS || s.charCodeAt(end) === PLUS;

function lowerAlnumSegment(s: string, from: number, to: number, min: number, max: number): boolean {
  if (to - from < min || to - from > max) return false;
  for (let i = from; i < to; i++) if (!isLowerAlnum(s.charCodeAt(i))) return false;
  return true;
}

/** A tail that reads as random: mixed case in random proportions, or one case with digits mixed
 * in; not hex; and with the entropy a random string of its length has. */
function randomTail(tail: string): boolean {
  if (isHexish(tail)) return false;
  let upper = 0;
  let lower = 0;
  let digits = 0;
  for (let i = 0; i < tail.length; i++) {
    const c = tail.charCodeAt(i);
    if (c >= UPPER_A && c <= UPPER_Z) upper++;
    else if (c >= LOWER_A && c <= LOWER_Z) lower++;
    else digits++;
  }
  const letters = upper + lower;
  // CamelCase identifiers capitalise one letter in five or fewer; random base62 about half.
  const mixedCase = upper > 0 && lower > 0 && upper / letters >= 0.2 && upper / letters <= 0.8;
  const oneCaseWithDigits =
    (upper === 0 || lower === 0) && letters > 0 && digits / tail.length >= 0.1;
  if (!mixedCase && !oneCaseWithDigits) return false;
  return shannonBits(tail) >= Math.min(4, 0.8 * Math.log2(tail.length));
}

/** Where a prefixed token in the run `[start, end)` begins its tail, or -1. The run's shape is
 * `prefix[_-]tail` or `prefix[_-]middle[_-]tail`: a lowercase prefix starting with a letter, an
 * optional lowercase middle, and an alphanumeric tail. */
function prefixedTail(s: string, start: number, end: number): number {
  let first = -1;
  let second = -1;
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c !== UNDERSCORE && c !== HYPHEN) continue;
    if (first < 0) first = i;
    else if (second < 0) second = i;
    else return -1;
  }
  if (first < 0) return -1;
  const tail = (second < 0 ? first : second) + 1;
  if (end - tail < prefixedMinTail) return -1;
  const c0 = s.charCodeAt(start);
  if (c0 < LOWER_A || c0 > LOWER_Z) return -1;
  if (!lowerAlnumSegment(s, start, first, 2, prefixedMaxPrefix)) return -1;
  if (second >= 0 && !lowerAlnumSegment(s, first + 1, second, 1, prefixedMaxMiddle)) return -1;
  return prefixedSkip.has(s.slice(start, first)) ? -1 : tail;
}

/** How many characters of a JSON escape (`\n`, `\b`, `\u00e9`, …) open the run at `start`, after
 * its backslash: they are not part of a key, and redacting them would leave a bare `\`. */
function escapeLength(s: string, start: number): number {
  if (s.charCodeAt(start - 1) !== BACKSLASH) return 0;
  const c = s[start];
  if (c === "b" || c === "f" || c === "n" || c === "r" || c === "t") return 1;
  if (s.charCodeAt(start) === LOWER_U && /^[0-9a-fA-F]{4}$/.test(s.slice(start + 1, start + 5))) {
    return 5;
  }
  return 0;
}

const providerAtRE = new RegExp(providerRE.source, "y");

/** Whether `token` is one the provider pattern names: a provider prefix alone (`sk_`, `pul-`, …)
 * followed by some other shape is not one, and is this rule's to catch. Matched on the token
 * alone, so an escape glued before it (`\nghp_…`) does not hide its start from `\b`. */
function providerShape(token: string): boolean {
  providerAtRE.lastIndex = 0;
  const m = providerAtRE.exec(token);
  return m !== null && providerEnd(token, m, { runEnd: -1, keyEnd: -1 }).end >= 0;
}

function redactPrefixedTokens(s: string, counts: RedactionCounts): string {
  if (s.length < prefixedMinTail + 3) return s;
  let out = "";
  let last = 0;
  for (let i = 0; i < s.length; ) {
    if (!isTokenChar(s.charCodeAt(i))) {
      i++;
      continue;
    }
    let start = i;
    while (i < s.length && isTokenChar(s.charCodeAt(i))) i++;
    const end = i;
    // A JSON escape glued to the key, as serialized strings carry them.
    if (start > 0) start += escapeLength(s, start);
    if (end - start < prefixedMinTail + 3) continue;
    if (continuesBase64(s, start, end)) continue;
    const tail = prefixedTail(s, start, end);
    if (tail < 0 || !randomTail(s.slice(tail, end))) continue;
    // A shape the provider pass names is its own rule's to redact, or to keep when that is off.
    if (providerShape(s.slice(start, end))) continue;
    out += `${s.slice(last, start)}[redacted:prefixed-token]`;
    last = end;
    add(counts, "prefixed-token", 1);
  }
  return last === 0 ? s : out + s.slice(last);
}

const entropyMinBits = 4.5;
const entropyMinAssign = 20;
const entropyMinStandalone = 28;

const stopWords = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "before",
  "but",
  "by",
  "dealt",
  "did",
  "do",
  "does",
  "for",
  "from",
  "have",
  "how",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "was",
  "we",
  "what",
  "when",
  "where",
  "which",
  "who",
  "with",
]);

function shannonBits(s: string): number {
  const freq = new Map<string, number>();
  for (const c of s) freq.set(c, (freq.get(c) ?? 0) + 1);
  let h = 0;
  const n = s.length;
  for (const c of freq.values()) {
    const p = c / n;
    h -= p * Math.log2(p);
  }
  return h;
}

function charClasses(s: string): number {
  let lower = false;
  let upper = false;
  let digit = false;
  let other = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 97 && c <= 122) lower = true;
    else if (c >= 65 && c <= 90) upper = true;
    else if (c >= 48 && c <= 57) digit = true;
    else other = true;
  }
  return [lower, upper, digit, other].filter(Boolean).length;
}

function isHexish(s: string): boolean {
  return /^[0-9a-fA-F-]+$/.test(s);
}

function looksLikePath(tok: string): boolean {
  if (
    !tok.startsWith("/") &&
    !tok.startsWith("~/") &&
    !tok.startsWith("./") &&
    !tok.startsWith("../")
  ) {
    return false;
  }
  if ((tok.match(/\//g) ?? []).length < 2) return false;
  return !tok.includes("=") && !tok.includes(":");
}

function entropyCandidate(tok: string): boolean {
  if (tok.length > 256 || isHexish(tok) || charClasses(tok) < 3) return false;
  if (tok.includes("/") && tok.toLowerCase() === tok) return false;
  if (looksLikePath(tok)) return false;
  return shannonBits(tok) >= entropyMinBits;
}

function assignmentValue(s: string, start: number): boolean {
  let i = start - 1;
  while (i >= 0 && (s[i] === '"' || s[i] === "'" || s[i] === " " || s[i] === "\t")) i--;
  if (i < 0 || (s[i] !== "=" && s[i] !== ":")) return false;
  i--;
  while (i >= 0 && (s[i] === '"' || s[i] === "'" || s[i] === " " || s[i] === "\t")) i--;
  const end = i + 1;
  while (i >= 0 && isWordChar(s.charCodeAt(i))) i--;
  const key = s.slice(i + 1, end);
  // A pure-digit key is the Telegram bot-token shape (12345678:AA…) — keep
  // it. Otherwise require a real word: two-letter keys are log noise.
  if (/^[0-9]+$/.test(key)) return key.length >= 6;
  if (key.length < 3) return false;
  return !stopWords.has(key.toLowerCase());
}

function standaloneLine(s: string, start: number, end: number): boolean {
  for (let i = start - 1; i >= 0 && s[i] !== "\n"; i--) {
    if (s[i] !== " " && s[i] !== "\t" && s[i] !== "\r") return false;
  }
  for (let j = end; j < s.length && s[j] !== "\n"; j++) {
    if (s[j] !== " " && s[j] !== "\t" && s[j] !== "\r") return false;
  }
  return true;
}

function isEntropyChar(code: number): boolean {
  return isAlnum(code) || code === PLUS || code === SLASH || code === UNDERSCORE || code === HYPHEN;
}

function entropySpans(s: string): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < s.length; ) {
    if (!isEntropyChar(s.charCodeAt(i))) {
      i++;
      continue;
    }
    const run = i;
    while (i < s.length && isEntropyChar(s.charCodeAt(i))) i++;
    if (i - run < entropyMinAssign) continue;
    let end = i;
    for (let pad = 0; pad < 2 && end < s.length && s[end] === "="; pad++) end++;
    out.push([run, end]);
    i = end;
  }
  return out;
}

function redactEntropy(s: string, counts: RedactionCounts): string {
  if (s.length < entropyMinAssign) return s;
  const spans = entropySpans(s);
  if (spans.length === 0) return s;
  let out = "";
  let last = 0;
  for (const [start, end] of spans) {
    const tok = s.slice(start, end);
    /* v8 ignore start -- spans hold only [A-Za-z0-9+/_-=], so a marker can never appear */
    if (tok.includes(REDACTION_MARKER)) continue;
    /* v8 ignore stop */
    const hit =
      (tok.length >= entropyMinAssign && assignmentValue(s, start) && entropyCandidate(tok)) ||
      (tok.length >= entropyMinStandalone &&
        standaloneLine(s, start, end) &&
        entropyCandidate(tok));
    if (!hit) continue;
    out += `${s.slice(last, start)}[redacted:entropy]`;
    last = end;
    add(counts, "entropy", 1);
  }
  if (last === 0) return s;
  return out + s.slice(last);
}
