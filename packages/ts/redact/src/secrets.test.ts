import { describe, expect, it } from "vitest";
import { redactSecrets } from "./secrets";

/** Fails when redacting grows faster than linearly: the inputs are timed at size `n` and `4n`
 * (best of three each, after a warm-up). Linear work takes about 4 times as long at `4n`, the
 * backtracking these tests guard against about 16 times, so the line is drawn at 10. A ratio, not a fixed budget, so a slow
 * or busy machine does not fail it; under 50 ms at `4n` passes outright, where noise dominates. */
function expectLinear(inputsOf: (n: number) => string[], n: number): void {
  const time = (size: number) => {
    const inputs = inputsOf(size);
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run++) {
      const started = performance.now();
      for (const input of inputs) redactSecrets(input);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };
  time(n);
  const small = time(n);
  const large = time(4 * n);
  if (large < 50) return;
  expect(large / Math.max(small, 1)).toBeLessThan(10);
}

describe("redactSecrets", () => {
  it("returns clean text unchanged with a zero count", () => {
    const input = "The watermark gate advanced to 2026-08-27; nothing secret here.";
    expect(redactSecrets(input)).toEqual({ text: input, count: 0, counts: {} });
  });

  it("returns empty text unchanged", () => {
    expect(redactSecrets("")).toEqual({ text: "", count: 0, counts: {} });
  });

  it("redacts PEM private key blocks including the delimiters", () => {
    const input = [
      "here is the key:",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEA0Zx0FAKE",
      "-----END RSA PRIVATE KEY-----",
      "done",
    ].join("\n");

    const { text, counts } = redactSecrets(input);

    expect(counts).toEqual({ "private-key": 1 });
    expect(text).toBe("here is the key:\n[redacted:private-key]\ndone");
  });

  it("redacts only the password of a connection URL, keeping user and host", () => {
    const { text, counts } = redactSecrets(
      "DATABASE_URL is postgres://admin:s3cr3t@db.internal:5432/app",
    );

    expect(counts).toEqual({ "url-credentials": 1 });
    expect(text).toBe(
      "DATABASE_URL is postgres://admin:[redacted:url-credentials]@db.internal:5432/app",
    );
  });

  it("splits a password containing '@' on the last '@'", () => {
    const { text } = redactSecrets("mysql://root:p@ss@db.host/x");

    expect(text).toBe("mysql://root:[redacted:url-credentials]@db.host/x");
  });

  it("redacts AWS secret access key assignments", () => {
    const { text, counts } = redactSecrets(
      "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY00",
    );

    expect(counts["aws-secret"]).toBe(1);
    expect(text).toContain("AWS_SECRET_ACCESS_KEY=[redacted:aws-secret]");
  });

  it("redacts AWS access key IDs anywhere in text", () => {
    const { text, counts } = redactSecrets("creds AKIAIOSFODNN7EXAMPLE end");

    expect(counts).toEqual({ "aws-access-key": 1 });
    expect(text).toBe("creds [redacted:aws-access-key] end");
  });

  it("redacts quoted secrets named in prose", () => {
    const { text, counts } = redactSecrets(
      'FATAL: password authentication failed with password "S3cr3tP@ssw0rd!"',
    );

    expect(counts).toEqual({ "quoted-secret": 1 });
    expect(text).toBe(
      'FATAL: password authentication failed with password "[redacted:quoted-secret]"',
    );
  });

  it("keeps the Bearer/Basic prefix and redacts only the token", () => {
    const bearer = redactSecrets("Authorization: Bearer abc.def-ghi_jkl~mno123456");
    expect(bearer.text).toBe("Authorization: Bearer [redacted:bearer-token]");

    const basic = redactSecrets("curl -H 'Authorization: Basic dXNlcjpwYXNzd29yZA=='");
    expect(basic.text).toContain("Basic [redacted:bearer-token]");
  });

  it("redacts JWTs, including Supabase-style keys", () => {
    const { text, counts } = redactSecrets(
      "anon key eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456ghi",
    );

    expect(counts).toEqual({ jwt: 1 });
    expect(text).toBe("anon key [redacted:jwt]");
  });

  it("redacts a JWT glued to a preceding word character", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.fake-signature";
    const forms = [
      // A JWT on its own line inside JSON-in-a-string: the escaped newline's `n` touches it.
      [`{"stdout": "output:\\n${jwt}\\n"}`, `{"stdout": "output:\\n[redacted:jwt]\\n"}`],
      [`"\\t${jwt}"`, `"\\t[redacted:jwt]"`],
      // URL-encoded `=` and space.
      [`?q=access_token%3D${jwt}`, `?q=access_token%3D[redacted:jwt]`],
      [`Authorization:%20${jwt}`, `Authorization:%20[redacted:jwt]`],
    ];

    for (const [input, expected] of forms) {
      expect(redactSecrets(input)).toEqual({ text: expected, count: 1, counts: { jwt: 1 } });
    }
  });

  it("scans a long run of repeated eyJ in linear time", () => {
    // An unbounded glued-JWT start rescanned the run from every inner `eyJ`: seconds, not ms.
    expectLinear((n) => ["eyJ".repeat(n)], 16_000);
    expect(redactSecrets("eyJ".repeat(64_000)).text).not.toContain("[redacted:jwt]");
  });

  it("scans crafted sk- and URL strings in linear time", () => {
    // Each took seconds (and grew quadratically) when the sk- and URL-credential rules were
    // backtracking expressions: 20,000 characters of sk- took about 0.5 s, 120 KB of `a://:b`
    // about 1.6 s. These are larger.
    expectLinear(
      (n) => [
        `sk-${"a".repeat(n)}_`,
        "sk-".repeat(n),
        "a://:b".repeat(n / 2),
        `${"a.".repeat(n)}://`,
        'fetch("http://localhost:3000/api/v1/x");'.repeat(n / 12),
      ],
      12_000,
    );
  });

  it("ends an sk- key and splits URL credentials where the patterns did", () => {
    const key = "Zz9".repeat(8);
    for (const [input, text] of [
      [`sk-proj_${key}-tail`, "[redacted:openai-key]-tail"],
      [`sk-${key}_x-${key}-`, "[redacted:openai-key]-"],
      [`sk-ant-api03-${key}`, "[redacted:anthropic-key]"],
      [`x-sk-${key} sk-short`, "x-[redacted:openai-key] sk-short"],
      [`sk--${key}`, "[redacted:openai-key]"],
      [`sk-${"a".repeat(19)}_`, `sk-${"a".repeat(19)}_`],
      ["postgres://u:p@ss@db:5432/x y", "postgres://u:[redacted:url-credentials]@db:5432/x y"],
      ["a.b+c://:pw@h@", "a.b+c://:[redacted:url-credentials]@h@"],
      ["x_http://u:pw@h", "x_http://u:pw@h"],
      ["1http://u:pw@h", "1http://u:pw@h"],
      ["+1.http://u:pw@h", "+1.http://u:[redacted:url-credentials]@h"],
      ["http://u@h:pw@h", "http://u@h:pw@h"],
      ["http://u:@h http://v:p@g", "http://u:@h http://v:[redacted:url-credentials]@g"],
    ]) {
      expect(redactSecrets(input as string).text, input).toBe(text);
    }
  });

  it("leaves dotted identifiers that merely contain eyJ alone", () => {
    for (const input of ["keyJsonSchema.properties.name", "surveyJson.data.items.length"]) {
      expect(redactSecrets(input).text).toBe(input);
    }
  });

  describe("generic credential assignments", () => {
    it("keeps the key name and redacts the value", () => {
      const { text, counts } = redactSecrets("export DATABASE_PASSWORD=hunter2hunter2hunter2");

      expect(counts).toEqual({ credential: 1 });
      expect(text).toBe("export DATABASE_PASSWORD=[redacted:credential]");
    });

    it("handles quoted JSON-style assignments", () => {
      const { text } = redactSecrets('{"api_key": "abcd1234efgh5678ijkl"}');

      expect(text).toBe('{"api_key": "[redacted:credential]"}');
    });

    it("handles escaped-JSON quotes between key and value", () => {
      const { text } = redactSecrets('paste: {\\"token\\": \\"abcd1234efgh5678ijkl\\"}');

      expect(text).toContain("[redacted:credential]");
      expect(text).not.toContain("abcd1234efgh5678ijkl");
    });

    it("catches bare *_KEY env vars whose name says neither api nor token", () => {
      const { text, counts } = redactSecrets("export GROQ_KEY=9f2b8c1d4e5a6f7b8c9d");

      expect(counts).toEqual({ credential: 1 });
      expect(text).toBe("export GROQ_KEY=[redacted:credential]");
    });

    it("catches a key name glued to an escaped line break, as JSONL transcripts carry it", () => {
      // Inside a JSON string every newline is the two characters `\n`, so an env var at the
      // start of a heredoc line is `\nR2_SECRET_ACCESS_KEY=…`: no word boundary before the R.
      const secret = "93b63e0000000000000000000000000000000000000000000000000000ce0c";
      const input = String.raw`cat > x.env <<'EOF'\nR2_ACCESS_KEY_ID=19bee4000000000000000000009309\nR2_SECRET_ACCESS_KEY=${secret}\nAWS_SECRET_ACCESS_KEY=${secret}\tapi_key=${secret}\nEOF`;

      const { text, counts } = redactSecrets(input);

      expect(text).not.toContain(secret);
      expect(text).not.toContain("19bee4");
      expect(text).toBe(
        String.raw`cat > x.env <<'EOF'\nR2_ACCESS_KEY_ID=[redacted:credential]\nR2_SECRET_ACCESS_KEY=[redacted:credential]\nAWS_SECRET_ACCESS_KEY=[redacted:aws-secret]\tapi_key=[redacted:credential]\nEOF`,
      );
      expect(counts).toEqual({ credential: 3, "aws-secret": 1 });
    });

    it("keeps the backslash of an escaped line break after an unquoted value", () => {
      // The trailing group tolerates escaped quotes (`\"`); a lone backslash is the start of
      // the next escape and must stay.
      const { text } = redactSecrets(
        String.raw`{"cmd":"export API_KEY=9f2b8c1d4e5a6f7b8c9d\necho ok"}`,
      );

      expect(text).toBe(String.raw`{"cmd":"export API_KEY=[redacted:credential]\necho ok"}`);
    });

    it("redacts a value shown alone on the line under its label, as consoles display it", () => {
      const keyId = "19bee4000000000000000000009309aa";
      const secret = "93b63e0000000000000000000000000000000000000000000000000000ce0c";
      const pasted = `Use the following credentials for S3 clients:\nAccess Key ID\n${keyId}\n\nSecret Access Key\n${secret}\n\nEndpoint https://x.r2.cloudflarestorage.com`;

      const plain = redactSecrets(pasted);
      expect(plain.text).toBe(
        "Use the following credentials for S3 clients:\nAccess Key ID\n[redacted:credential]\n\nSecret Access Key\n[redacted:credential]\n\nEndpoint https://x.r2.cloudflarestorage.com",
      );
      expect(plain.counts).toEqual({ credential: 2 });

      // The same paste inside a JSON string: the newlines are escaped.
      const escaped = redactSecrets(JSON.stringify({ text: pasted })).text;
      expect(escaped).not.toContain(keyId);
      expect(escaped).not.toContain(secret);
      expect(JSON.parse(escaped)).toEqual({
        text: "Use the following credentials for S3 clients:\nAccess Key ID\n[redacted:credential]\n\nSecret Access Key\n[redacted:credential]\n\nEndpoint https://x.r2.cloudflarestorage.com",
      });
    });

    it("scans a label followed by a long run of blanks in linear time", () => {
      // `[ \t]*:?[ \t]*` after the label split the run every possible way before failing: a
      // label and 240k tabs took 54 s.
      const inputsOf = (blanks: number) => [
        `password${"\t".repeat(blanks)}x`,
        `secret key${" ".repeat(blanks)}x`,
        `token${"\t".repeat(blanks)}:x`,
        `api key:${" ".repeat(blanks)}x`,
        `\\nclient secret${" \t".repeat(blanks / 2)}:${"\t".repeat(blanks)}`,
      ];
      expectLinear(inputsOf, 10_000);
      for (const input of inputsOf(200_000)) expect(redactSecrets(input).text).toBe(input);
      // The same separators still match: blanks, a colon, blanks, the value on the next line.
      const value = "19bee4000000000000000000009309aa";
      for (const sep of ["", " \t ", ":", " : ", "\t:"]) {
        expect(redactSecrets(`Secret Key${sep}\n${value}`).text).toBe(
          `Secret Key${sep}\n[redacted:credential]`,
        );
      }
    });

    it("leaves prose under a credential heading alone", () => {
      const input =
        "## API key\nThe key is read from Secret Manager at boot.\n\nToken\nRotate it with pulumi config set.";

      expect(redactSecrets(input).text).toBe(input);
    });

    it("treats *_KEY_ID as a credential name too", () => {
      const { text } = redactSecrets("R2_ACCESS_KEY_ID=19bee4000000000000000000009309");

      expect(text).toBe("R2_ACCESS_KEY_ID=[redacted:credential]");
    });

    it("leaves lowercase cache_key-style yaml alone", () => {
      const input = "cache_key: build-artifacts-v2";

      expect(redactSecrets(input).text).toBe(input);
    });

    it("redacts a refresh token shorter than the generic 16-character floor", () => {
      const forms = [
        [
          '{\n  "refresh_token": "abc123def456"\n}',
          '{\n  "refresh_token": "[redacted:credential]"\n}',
        ],
        ['{"refresh_token":"abc123def456"}', '{"refresh_token":"[redacted:credential]"}'],
        [
          '{\\"refresh_token\\": \\"abc123def456\\"}',
          '{\\"refresh_token\\": \\"[redacted:credential]\\"}',
        ],
        ["refresh_token=abc123def456", "refresh_token=[redacted:credential]"],
        ["refreshToken: abc123def456", "refreshToken: [redacted:credential]"],
        ["REFRESH-TOKEN=abc123def456", "REFRESH-TOKEN=[redacted:credential]"],
      ];

      for (const [input, expected] of forms) {
        expect(redactSecrets(input)).toEqual({
          text: expected,
          count: 1,
          counts: { credential: 1 },
        });
      }
    });

    it("gives access and id tokens the same 8-character floor as refresh tokens", () => {
      const forms = [
        ['{"access_token":"opaque12345"}', '{"access_token":"[redacted:credential]"}'],
        ["id_token=abc123def456", "id_token=[redacted:credential]"],
        [
          '\\n  \\"accessToken\\": \\"opaque12345\\"',
          '\\n  \\"accessToken\\": \\"[redacted:credential]\\"',
        ],
      ];

      for (const [input, expected] of forms) {
        expect(redactSecrets(input)).toEqual({
          text: expected,
          count: 1,
          counts: { credential: 1 },
        });
      }
    });

    it("leaves empty and null refresh tokens alone", () => {
      for (const input of ['{"refresh_token": null}', '{"refresh_token": ""}']) {
        expect(redactSecrets(input).text).toBe(input);
      }
    });

    it("catches non-English credential words", () => {
      const { text, counts } = redactSecrets("пароль: abcd1234efgh5678ijkl");

      expect(counts).toEqual({ credential: 1 });
      expect(text).toBe("пароль: [redacted:credential]");
    });
  });

  describe("seshi tokens (X5.9)", () => {
    const token = `seshi_${"0123456789abcdef0123"}_${"aB3_-".repeat(8)}xY-`;

    it("redacts one in prose, however it ends", () => {
      expect(redactSecrets(`my token is ${token} ok`)).toMatchObject({
        text: "my token is [redacted:seshi-token] ok",
        counts: { "seshi-token": 1 },
      });
      expect(redactSecrets(`"${token}"`).text).toBe('"[redacted:seshi-token]"');
    });

    it("leaves something shaped otherwise alone", () => {
      expect(redactSecrets("seshi_status is fine").text).toBe("seshi_status is fine");
    });
  });

  describe("provider tokens", () => {
    it.each([
      ["github-token", "push with ghp_abcdefghijklmnopqrstuvwx0123456789"],
      ["github-token", "pat github_pat_11ABCDEFG0_abcdefghijklmnopqrstuv"],
      ["gitlab-token", "ci glpat-abcdefghij0123456789"],
      ["stripe-key", "stripe sk_live_abcdefghijklmnop"],
      ["user-key", "key sk_user_abcdef1234567890"],
      ["anthropic-key", "llm sk-ant-api03-abcdefghijklmnopqrstuvwxyz"],
      ["openai-key", "openai sk-proj-abcdefghijklmnopqrstuvwxyz"],
      ["groq-key", "groq gsk_abcdefghijklmnopqrstuvwxyz"],
      ["xai-key", "xai xai-abcdefghijklmnopqrstuvwxyz"],
      ["huggingface-token", "hf hf_abcdefghijklmnopqrstuvwxyz"],
      ["npm-token", "publish npm_abcdefghijklmnopqrstuvwxyz0123456789"],
      ["slack-token", "hook xoxb-1234567890-abcdefghij"],
      ["google-api-key", "maps AIzaSyA1234567890abcdefghijklmnopqrstuv"],
      // Assembled at runtime so GitHub push protection does not flag the fixtures.
      ["pulumi-token", `login ${"pul"}-${"0123456789abcdef".repeat(2)}01234567`],
      ["supabase-token", `deploy ${"sbp"}_${"0123456789abcdef".repeat(2)}01234567`],
    ])("labels %s", (kind, input) => {
      const { text, counts } = redactSecrets(input);

      expect(counts[kind]).toBe(1);
      expect(text).toContain(`[redacted:${kind}]`);
    });

    // `sk_user_` keys are the prefix + token_urlsafe, so '-' and '_' appear mid-key.
    it.each([
      ["hyphen", "sk_user_aB3xY7pQ9zK2-mN8vR4tWcD5fGh6JkL1mN0pQ2rS4tU6"],
      ["underscore", "sk_user_aB3xY7pQ9zK2_mN8vR4tWcD5fGh6JkL1mN0pQ2rS4tU6"],
    ])("redacts a whole sk_user_ key containing a %s", (_name, key) => {
      const prose = redactSecrets(`use ${key} for auth`);
      expect(prose.text).toBe("use [redacted:user-key] for auth");
      expect(prose.counts).toEqual({ "user-key": 1 });

      const json = redactSecrets(`{"header": "${key}"}`);
      expect(json.text).toBe('{"header": "[redacted:user-key]"}');
    });
  });

  describe("prefixed tokens", () => {
    // Assembled at runtime so secret scanners do not flag the fixtures.
    const tail = "Xq7Rm2Pb9TzLw4Vn8Kd3Hs6F";
    const key = `${"keen"}_${tail}`;

    it("redacts a vendor_<random> key pasted mid-sentence", () => {
      const { text, counts } = redactSecrets(`here's my keenable key ${key}, use it`);

      expect(counts).toEqual({ "prefixed-token": 1 });
      expect(text).toBe("here's my keenable key [redacted:prefixed-token], use it");
    });

    it.each([
      ["a two-segment prefix", `${"acme"}_live_${tail}`],
      ["a hyphen", `${"tok"}-${tail}`],
      ["a lowercase-and-digit tail", `${"acme"}_k7x2m9p4q8w3n6v1z5r0t2y8`],
      ["an uppercase-and-digit tail", `${"acme"}_K7X2M9P4Q8W3N6V1Z5R0T2Y8`],
    ])("redacts a key with %s", (_name, k) => {
      expect(redactSecrets(`token is ${k} ok`).text).toBe("token is [redacted:prefixed-token] ok");
    });

    it.each([
      [
        `POST https://hooks.example.com/${key}`,
        "POST https://hooks.example.com/[redacted:prefixed-token]",
      ],
      [
        `POST https://hooks.example.com/${key}/events`,
        "POST https://hooks.example.com/[redacted:prefixed-token]/events",
      ],
    ])("redacts a key in a URL path: %s", (input, expected) => {
      expect(redactSecrets(input).text).toBe(expected);
    });

    it("redacts the key after an assignment or inside a URL", () => {
      expect(redactSecrets(`curl https://api.example.com/v1?k=${key}&q=1`).text).toBe(
        "curl https://api.example.com/v1?k=[redacted:prefixed-token]&q=1",
      );
    });

    it.each([
      "use_ReactQueryClientProvider",
      "get_user_profile_settings_handler_for_admins",
      "test_shouldReturnUserForAdminCaseWhenEnabled",
      "migration_20240101120000_add_users",
      "v1_PaginatedListResponseOfUsers",
      "build-2024120912000000000000",
      "abc_12345678901234567890123",
      "commit_d3b07384d113edec49eaa6238ad5ff00d3b07384",
      "toolu_01HxQ7vB9kZ3mN8pR2sT5wY4",
      "msg_01XyZaB3xY7pQ9zK2mN8vR4tW",
      "chatcmpl-AbC123dEf456GhI789jKl0",
      "integrity sha512-Aup7aUOfpbAUg2ROOJN6Iw5f9DMBlzu0mIkm+Abc/def==",
      "data:image/png;base64,iVBORw0KGgo/aaa_Xq7Rm2Pb9TzLw4Vn8Kd3Hs6F+",
      "Xq7_Rm2Pb9TzLw4Vn8Kd3Hs6FAAA",
      "a_b_c_Xq7Rm2Pb9TzLw4Vn8Kd3Hs6F",
      "q_Xq7Rm2Pb9TzLw4Vn8Kd3Hs6F",
      "a_b_Xq7Rm2Pb9TzLw4Vn8Kd3Hs6F",
    ])("leaves %s alone", (input) => {
      expect(redactSecrets(input).counts["prefixed-token"]).toBeUndefined();
    });

    it("leaves a provider's shape to its own rule, even when that rule is off", () => {
      const token = `${"ghp"}_abcdefghijklmnopqrstuvwx0123456789`;
      const off = new Set(["github-token", "entropy"]);
      for (const input of [`push with ${token} ok`, JSON.stringify({ text: `\n${token} ok` })]) {
        expect(redactSecrets(input, off).text).toBe(input);
      }
    });

    it.each(["\b", "\f", "\u0001"])("keeps a %j escape glued to the key whole", (esc) => {
      const escaped = redactSecrets(JSON.stringify({ text: `${esc}${key} ok` })).text;
      expect(JSON.parse(escaped)).toEqual({ text: `${esc}[redacted:prefixed-token] ok` });
    });

    it("keeps an escaped line break glued to the key, so the JSON stays valid", () => {
      const escaped = redactSecrets(JSON.stringify({ text: `key:\n${key}\tok` })).text;
      expect(JSON.parse(escaped)).toEqual({ text: "key:\n[redacted:prefixed-token]\tok" });
    });

    it("redacts a provider prefix followed by a shape its provider rule does not name", () => {
      expect(redactSecrets(`key ${"sk"}_${tail} ok`).text).toBe("key [redacted:prefixed-token] ok");
      expect(redactSecrets(`key ${"pul"}-${tail} ok`).text).toBe(
        "key [redacted:prefixed-token] ok",
      );
    });

    it("can be turned off by its id", () => {
      const input = `key ${key} here`;
      expect(redactSecrets(input, new Set(["prefixed-token"])).text).toBe(input);
    });

    it("scans a long token run in linear time", () => {
      const inputsOf = (n: number) => [
        `${"a".repeat(n)}`,
        `ab_${"Xq7Rm2".repeat(n / 6)}`,
        `${"ab_".repeat(n / 3)}`,
        `${"x_Xq7Rm2Pb9TzLw4Vn8Kd3Hs6F ".repeat(n / 27)}`,
      ];
      expectLinear(inputsOf, 200_000);
    });
  });

  it("keeps the closing quote of an outer string after an unquoted credential", () => {
    const { text } = redactSecrets('curl -H "X-Api-Key: abcd1234efgh5678ijkl" https://api');

    expect(text).toBe('curl -H "X-Api-Key: [redacted:credential]" https://api');
  });

  describe("entropy pass", () => {
    it("redacts a high-entropy assignment value no pattern knows", () => {
      const { text, counts } = redactSecrets("DEPLOY_CRED=aB3xY7pQ9zK2mN8vR4tWcD5f");

      expect(counts).toEqual({ entropy: 1 });
      expect(text).toBe("DEPLOY_CRED=[redacted:entropy]");
    });

    it("redacts a high-entropy token standing alone on its line", () => {
      const { text, counts } = redactSecrets("paste:\n  aB3xY7pQ9zK2mN8vR4tWcD5fGh6J\ndone");

      expect(counts).toEqual({ entropy: 1 });
      expect(text).toBe("paste:\n  [redacted:entropy]\ndone");
    });

    it("leaves hex digests alone", () => {
      const input = "commit d3b07384d113edec49eaa6238ad5ff00d3b07384";

      expect(redactSecrets(input).counts.entropy).toBeUndefined();
    });

    it("leaves filesystem paths alone even when they carry entropy", () => {
      const input = "/private/tmp/aB3xY7pQ9zK2mN8vR4tW-Users-alice/scratch";

      expect(redactSecrets(input).text).toBe(input);
    });

    it("does not fire on prose after a stop-word key", () => {
      const input = "moved to: aB3xY7pQ9zK2mN8vR4tWcD5f";

      expect(redactSecrets(input).counts.entropy).toBeUndefined();
    });

    it("skips markers left by earlier rules", () => {
      const { text, counts } = redactSecrets(
        "token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456ghi",
      );

      expect(counts).toEqual({ jwt: 1 });
      expect(text).toBe("token: [redacted:jwt]");
    });

    it("skips the pass entirely for text shorter than any candidate token", () => {
      const input = "ok, thanks!";

      expect(redactSecrets(input)).toEqual({ text: input, count: 0, counts: {} });
    });

    it("leaves hex digests and single-class values alone even as assignment values", () => {
      const hex = "SHA=d3b07384d113edec49eaa6238ad5ff00d3b07384";
      const lowerOnly = "CRED=abcdefghijklmnopqrstuvwxyz";

      expect(redactSecrets(hex).text).toBe(hex);
      expect(redactSecrets(lowerOnly).text).toBe(lowerOnly);
    });

    it("leaves a lowercase slash-separated value alone (a path segment, not base64)", () => {
      const input = "dir=/usr/local/lib/python3-site-packages9";

      expect(redactSecrets(input).text).toBe(input);
    });

    it("treats a rooted value with a single separator as a blob rather than a path", () => {
      const { text, counts } = redactSecrets("CRED=/aB3xY7pQ9zK2mN8vR4tWcD5f");

      expect(counts).toEqual({ entropy: 1 });
      expect(text).toBe("CRED=[redacted:entropy]");
    });

    it("treats a slash-laden token carrying base64 padding as a blob, not a path", () => {
      const { text, counts } = redactSecrets("/tmp/aB3xY7pQ9zK2mN8vR4tWcD5f/blob==");

      expect(counts).toEqual({ entropy: 1 });
      expect(text).toBe("[redacted:entropy]");
    });

    it("tolerates whitespace and quotes between the key and the assignment", () => {
      const { text, counts } = redactSecrets('"DEPLOY_CRED" = aB3xY7pQ9zK2mN8vR4tWcD5f');

      expect(counts).toEqual({ entropy: 1 });
      expect(text).toBe('"DEPLOY_CRED" = [redacted:entropy]');
    });

    it("accepts a long pure-digit key (Telegram bot-token shape) but not a short one", () => {
      const bot = redactSecrets("123456789:AAH4Qk7pZxTyW3mN9vRbC2dLg8sJ1e");
      expect(bot.counts).toEqual({ entropy: 1 });
      expect(bot.text).toBe("123456789:[redacted:entropy]");

      const noise = "42:AAH4Qk7pZxTyW3mN9vRbC2dLg8sJ1e";
      expect(redactSecrets(noise).text).toBe(noise);
    });

    it("rejects two-letter keys as log noise", () => {
      const input = "ab=aB3xY7pQ9zK2mN8vR4tWcD5f";

      expect(redactSecrets(input).text).toBe(input);
    });

    it("requires a standalone token to be alone on its line, ignoring trailing whitespace", () => {
      const trailingText = "paste:\n  aB3xY7pQ9zK2mN8vR4tWcD5fGh6J done";
      expect(redactSecrets(trailingText).text).toBe(trailingText);

      const trailingSpace = redactSecrets("paste:\n  aB3xY7pQ9zK2mN8vR4tWcD5fGh6J  \t\r\ndone");
      expect(trailingSpace.counts).toEqual({ entropy: 1 });
      expect(trailingSpace.text).toBe("paste:\n  [redacted:entropy]  \t\r\ndone");
    });
  });

  it("counts every match across kinds and reports a total", () => {
    const input =
      "first AKIAIOSFODNN7EXAMPLE then AKIA0123456789ABCDEF and xoxb-1234567890-abcdefghij";

    const { count, counts } = redactSecrets(input);

    expect(counts).toEqual({ "aws-access-key": 2, "slack-token": 1 });
    expect(count).toBe(3);
  });

  it("leaves short or non-secret-looking values alone", () => {
    const input = "the token count was 42 and password rules require 8 chars";

    expect(redactSecrets(input).count).toBe(0);
  });
});
