import { DuckDBInstance, type DuckDBType } from "@duckdb/node-api";
import { describe, expect, it } from "vitest";
import { DuckdbEngine, jsonValue, maskValues, prepareKind, storageSecret } from "./engine";

describe("jsonValue", () => {
  it("gives integers as numbers at any depth: lists, arrays, structs, maps, unions", async () => {
    const connection = await (await DuckDBInstance.create(":memory:")).connect();
    const reader = await connection.runAndReadAll(
      "SELECT 1::BIGINT AS n, [1::BIGINT, NULL] AS l, {'a': 3::BIGINT, 'b': [4::HUGEINT]} AS s, map([5::BIGINT], [6::BIGINT]) AS m, [7::BIGINT, 8]::BIGINT[2] AS arr, union_value(n := 9::BIGINT) AS u, 1.5::DECIMAL(4,1) AS d, ['x'] AS t, 18446744073709551615::UBIGINT AS big",
    );
    const types = reader.columnTypes();
    const row = (reader.getRowsJson()[0] ?? []).map((v, i) => jsonValue(v, types[i] as DuckDBType));
    expect(row).toEqual([
      1,
      [1, null],
      { a: 3, b: [4] },
      [{ key: 5, value: 6 }],
      [7, 8],
      { tag: "n", value: 9 },
      1.5,
      ["x"],
      "18446744073709551615",
    ]);
    connection.closeSync();
  });
});

describe("storageSecret", () => {
  it("makes no secret for a folder index", () => {
    expect(storageSecret(undefined)).toBeUndefined();
  });

  it("gives a credential as PROVIDER config, and leaves none to the machine's credential chain", () => {
    expect(
      storageSecret(JSON.stringify({ google_service_account_key: "{}", aws_region: "x" })),
    ).toContain("PROVIDER config");
    expect(storageSecret({ google_storage_token: "tok-123" })).toContain(
      "PROVIDER config, STORAGE_OPTIONS map(['google_storage_token']::VARCHAR[], ['tok-123']::VARCHAR[])",
    );
    expect(
      storageSecret({
        aws_access_key_id: "ASIA",
        aws_secret_access_key: "s",
        aws_session_token: "t",
        aws_region: "us-west-2",
      }),
    ).toContain("PROVIDER config");
    expect(storageSecret("{}")).toContain("PROVIDER credential_chain");
    expect(storageSecret(JSON.stringify({ aws_region: "us-east-1" }))).toContain(
      "PROVIDER credential_chain, STORAGE_OPTIONS map(['aws_region']::VARCHAR[], ['us-east-1']::VARCHAR[])",
    );
    // A key file as Google writes it: JSON over several lines.
    const key = '{\n  "type": "service_account",\n  "private_key": "-----BEGIN-----\\nabc\\n"\n}\n';
    expect(storageSecret(JSON.stringify({ google_service_account_key: key }))).toContain(
      `['${key}']::VARCHAR[]`,
    );
    expect(() => storageSecret({ google_storage_token: "bad\0token" })).toThrow(/NUL/);
    expect(() => storageSecret({ "google_storage_token\n": "tok" })).toThrow(/control character/);
  });

  it("masks every option value, and each line of one, in an error about the secret", () => {
    const options = { google_service_account_key: '{\n  "private_key": "s3cr3t-line"\n}', a: "ab" };
    const said = maskValues(
      `Invalid Input Error: near "  "private_key": "s3cr3t-line"" in ${options.google_service_account_key}`,
      options,
    );
    expect(said).not.toContain("s3cr3t-line");
    expect(said).toContain("Invalid Input Error");
    expect(maskValues("x", "not json")).toBe("the storage options are not JSON");
  });

  it("executes a DuckDB query with per-query request.setup.storage_options", async () => {
    const engine = new DuckdbEngine();
    const res = await engine.run({
      id: "q1",
      engine: "duckdb",
      sql: "SELECT 1 AS ok",
      setup: {
        tables: { sessions: "", events: "", llm_calls: "" },
        views: [],
        storage_options: {
          google_storage_token: "short-lived-token",
        },
      },
      limits: {
        max_rows: 10,
        max_bytes: 65536,
        timeout_ms: 5000,
      },
    });
    // When the lance extension is not installed in the unit test env, DuckdbEngine reports
    // unavailable cleanly; when it is installed, the query executes with the per-query secret.
    if (!res.ok) {
      expect(res.error.kind).toBe("unavailable");
    } else {
      expect(res.rows).toEqual([[1]]);
      // Each phase is timed, and together they are the whole of elapsed_ms (to rounding).
      const t = res.timings;
      expect(t).toBeDefined();
      const sum =
        (t?.setup_ms ?? 0) + (t?.check_ms ?? 0) + (t?.prepare_ms ?? 0) + (t?.execute_ms ?? 0);
      expect(Math.abs(sum - res.elapsed_ms)).toBeLessThanOrEqual(3);
    }
  });
});

describe("prepareKind", () => {
  it("keeps the statement's own errors as bind, and nothing that opened the index", () => {
    expect(prepareKind('Binder Error: Referenced column "x" not found')).toBe("bind");
    expect(prepareKind('Parser Error: syntax error at or near "FROM"')).toBe("bind");
    expect(prepareKind("Catalog Error: Table with name t does not exist!")).toBe("bind");
    // A member gets seshi's words for these, not a URI naming the index's bucket.
    expect(
      prepareKind("IO Error: Generic S3 error: s3://bucket/prefix/search/d/g1/events.lance: 503"),
    ).toBe("runtime");
    expect(prepareKind("Out of Memory Error: failed to allocate")).toBe("memory");
  });
});
