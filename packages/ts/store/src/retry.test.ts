import type { Fetch } from "@seshi/model";
import { describe, expect, it } from "vitest";
import { AzureStore } from "./azure";
import { GcsStore } from "./gcs";
import {
  RETRY_ATTEMPTS,
  RETRY_MAX_WAIT_MS,
  type RetryOptions,
  retryAfterMs,
  retryingFetch,
} from "./retry";
import { S3Store } from "./s3";
import { type Store, StoreError } from "./store";

/** A fetch that answers each request with the next of `answers` (the last one repeats), and
 * the waits a retry made, with no time passing. */
function scripted(answers: (() => Response | Promise<Response>)[]) {
  const requests: string[] = [];
  const waits: number[] = [];
  const fetch = async (input: string, init?: RequestInit) => {
    requests.push(`${init?.method ?? "GET"} ${new URL(input).pathname}`);
    const next = answers[Math.min(requests.length - 1, answers.length - 1)];
    return (next as () => Response | Promise<Response>)();
  };
  const retry: RetryOptions = {
    sleep: async (ms, signal) => {
      signal?.throwIfAborted();
      waits.push(ms);
    },
    random: () => 0.5,
    now: () => Date.parse("2026-12-01T00:00:00Z"),
  };
  return { fetch, retry, requests, waits };
}

const status =
  (code: number, body = "", headers: Record<string, string> = {}) =>
  () =>
    new Response(body, { status: code, headers });

describe("retryingFetch", () => {
  it("asks again after a 503, waiting as long as its Retry-After says", async () => {
    const { fetch, retry, requests, waits } = scripted([
      status(503, "", { "retry-after": "2" }),
      status(200, "ok"),
    ]);
    const answer = await retryingFetch(fetch, retry)("http://b/k");
    expect(await answer.text()).toBe("ok");
    expect(requests).toHaveLength(2);
    expect(waits).toEqual([2000]);
  });

  it("reads Retry-After as an HTTP date", () => {
    const now = Date.parse("2026-12-01T00:00:00Z");
    expect(retryAfterMs("Tue, 01 Dec 2026 00:00:03 GMT", now)).toBe(3000);
    expect(retryAfterMs("Tue, 01 Dec 2026 00:00:00 GMT", now + 500)).toBe(0);
    expect(retryAfterMs("soon", now)).toBeUndefined();
    expect(retryAfterMs(null, now)).toBeUndefined();
  });

  it("backs off exponentially when the answer names no wait", async () => {
    const { fetch, retry, waits } = scripted([status(500), status(502), status(504), status(200)]);
    expect((await retryingFetch(fetch, retry)("http://b/k")).status).toBe(200);
    // random() 0.5 is no jitter: 200, 400, 800.
    expect(waits).toEqual([200, 400, 800]);
  });

  it("jitters each wait to between half and one and a half times its step", async () => {
    const low = scripted([status(503), status(200)]);
    await retryingFetch(low.fetch, { ...low.retry, random: () => 0 })("http://b/k");
    const high = scripted([status(503), status(200)]);
    await retryingFetch(high.fetch, { ...high.retry, random: () => 0.999 })("http://b/k");
    expect(low.waits[0]).toBe(100);
    expect(high.waits[0]).toBeCloseTo(299.8);
  });

  it("gives up on a persistent 503 after its attempts, and hands back the last answer", async () => {
    const { fetch, retry, requests, waits } = scripted([status(503, "SlowDown")]);
    const answer = await retryingFetch(fetch, retry)("http://b/k");
    expect(answer.status).toBe(503);
    expect(await answer.text()).toBe("SlowDown");
    expect(requests).toHaveLength(RETRY_ATTEMPTS);
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(RETRY_MAX_WAIT_MS);
  });

  it("does not wait past its budget: a Retry-After longer than what is left ends it at once", async () => {
    const { fetch, retry, requests, waits } = scripted([
      status(429, "", { "retry-after": "4" }),
      status(429, "", { "retry-after": "30" }),
      status(200),
    ]);
    const answer = await retryingFetch(fetch, { ...retry, maxWaitMs: 5000 })("http://b/k");
    expect(answer.status).toBe(429);
    expect(requests).toHaveLength(2);
    expect(waits).toEqual([4000]);
  });

  it("sends a network failure's request again, and throws the last error when it keeps failing", async () => {
    let calls = 0;
    const flaky = async () => {
      if (++calls < 3) throw new TypeError("socket hang up");
      return new Response("ok");
    };
    const { retry, waits } = scripted([]);
    expect(await (await retryingFetch(flaky, retry)("http://b/k")).text()).toBe("ok");
    expect(waits).toHaveLength(2);

    const down = async () => {
      throw new TypeError("Unable to connect");
    };
    await expect(retryingFetch(down, retry)("http://b/k")).rejects.toThrow("Unable to connect");
  });

  it("stops at once when aborted during a wait, and sends nothing after", async () => {
    let calls = 0;
    const busy = async () => {
      calls++;
      return new Response("", { status: 503, headers: { "retry-after": "1" } });
    };
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(new Error("pass stopped")), 20);
    // The default sleep: a real one-second timer the abort must cut short.
    await expect(
      retryingFetch(busy, { random: () => 0.5 })("http://b/k", { signal: controller.signal }),
    ).rejects.toThrow("pass stopped");
    expect(Date.now() - started).toBeLessThan(500);
    expect(calls).toBe(1);
  });

  it("sends nothing when the signal aborted before the first attempt", async () => {
    let calls = 0;
    const fetch = async () => {
      calls++;
      return new Response("ok");
    };
    const controller = new AbortController();
    controller.abort(new Error("gone"));
    await expect(retryingFetch(fetch)("http://b/k", { signal: controller.signal })).rejects.toThrow(
      "gone",
    );
    expect(calls).toBe(0);
  });

  it("sends a GET again when its body fails partway, and hands back the whole body", async () => {
    let calls = 0;
    const fetch = async () => {
      calls++;
      if (calls > 1) return new Response("whole body");
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("whole"));
          controller.error(new TypeError("socket closed"));
        },
      });
      return new Response(body);
    };
    const { retry, waits } = scripted([]);
    const answer = await retryingFetch(fetch, retry)("http://b/k");
    expect(await answer.text()).toBe("whole body");
    expect(calls).toBe(2);
    expect(waits).toHaveLength(1);
  });

  it("does not send an aborted request again", async () => {
    const { retry, waits } = scripted([]);
    let calls = 0;
    const aborted = async () => {
      calls++;
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    };
    await expect(retryingFetch(aborted, retry)("http://b/k")).rejects.toThrow("aborted");
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
  });

  it("sends a write once, and does not repeat answers that will not change", async () => {
    for (const method of ["PUT", "POST", "DELETE"]) {
      const { fetch, retry, requests } = scripted([status(503)]);
      expect((await retryingFetch(fetch, retry)("http://b/k", { method })).status).toBe(503);
      expect(requests).toHaveLength(1);
    }
    for (const code of [400, 403, 404, 412, 501]) {
      const { fetch, retry, requests } = scripted([status(code)]);
      expect((await retryingFetch(fetch, retry)("http://b/k")).status).toBe(code);
      expect(requests).toHaveLength(1);
    }
  });
});

describe("the stores retry reads", () => {
  it("S3: a 503 SlowDown with Retry-After, then the object", async () => {
    const { fetch, retry, requests, waits } = scripted([
      status(503, "<Error><Code>SlowDown</Code></Error>", { "retry-after": "1" }),
      status(200, "body", { etag: '"e1"' }),
    ]);
    const store = S3Store.fromUrl("s3://b/p", {
      endpoint: "http://s3.test",
      credentials: { accessKeyId: "AKID", secretAccessKey: "secret" },
      fetch,
      retry,
    });
    expect(await store.get("k", { retry: true })).toEqual({
      body: new TextEncoder().encode("body"),
      etag: "e1",
    });
    expect(requests).toEqual(["GET /b/p/k", "GET /b/p/k"]);
    expect(waits).toEqual([1000]);
  });

  it("S3: a LIST answered 503 until the attempts are spent fails as it did, after them", async () => {
    const { fetch, retry, requests } = scripted([
      status(
        503,
        "<Error><Code>SlowDown</Code><Message>Reduce your request rate.</Message></Error>",
      ),
    ]);
    const store = S3Store.fromUrl("s3://b", {
      endpoint: "http://s3.test",
      credentials: { accessKeyId: "AKID", secretAccessKey: "secret" },
      fetch,
      retry,
    });
    const err = await store.list("owners/", { retry: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect(String((err as Error).message)).toContain("503 SlowDown");
    expect(requests).toHaveLength(RETRY_ATTEMPTS);
  });

  it("S3: a PUT answered 503 is not sent again", async () => {
    const { fetch, retry, requests } = scripted([status(503)]);
    const store = S3Store.fromUrl("s3://b", {
      endpoint: "http://s3.test",
      credentials: { accessKeyId: "AKID", secretAccessKey: "secret" },
      fetch,
      retry,
    });
    await expect(store.put("k", new Uint8Array([1]))).rejects.toBeInstanceOf(StoreError);
    expect(requests).toHaveLength(1);
  });

  it("GCS: a 429 rateLimitExceeded with Retry-After, then the object", async () => {
    const { fetch, retry, requests, waits } = scripted([
      status(
        429,
        JSON.stringify({ error: { code: 429, errors: [{ reason: "rateLimitExceeded" }] } }),
        { "retry-after": "3" },
      ),
      status(200, "body", { "x-goog-generation": "7" }),
    ]);
    const store = GcsStore.fromUrl("gs://b/p", {
      endpoint: "http://gcs.test",
      env: { STORAGE_EMULATOR_HOST: "x" },
      fetch,
      retry,
    });
    expect(await store.get("k", { retry: true })).toEqual({
      body: new TextEncoder().encode("body"),
      etag: "7",
    });
    expect(requests).toHaveLength(2);
    expect(waits).toEqual([3000]);
  });

  it("Azure: a 503 ServerBusy with Retry-After, then the blob", async () => {
    const { fetch, retry, requests, waits } = scripted([
      status(503, "<Error><Code>ServerBusy</Code></Error>", {
        "retry-after": "1",
        "x-ms-error-code": "ServerBusy",
      }),
      status(200, "body", { etag: '"0x1"' }),
    ]);
    const store = AzureStore.fromUrl("az://c/p", {
      account: "acct",
      endpoint: "http://azure.test/acct",
      credentials: { accountKey: Buffer.from("k").toString("base64") },
      env: {},
      fetch,
      retry,
    });
    expect(await store.get("k", { retry: true })).toEqual({
      body: new TextEncoder().encode("body"),
      etag: "0x1",
    });
    expect(requests).toHaveLength(2);
    expect(waits).toEqual([1000]);
  });

  it("sends each read once when retry is off, even one that asks", async () => {
    const { fetch, requests } = scripted([status(503)]);
    const store = S3Store.fromUrl("s3://b", {
      endpoint: "http://s3.test",
      credentials: { accessKeyId: "AKID", secretAccessKey: "secret" },
      fetch,
      retry: false,
    });
    await expect(store.get("k", { retry: true })).rejects.toBeInstanceOf(StoreError);
    expect(requests).toHaveLength(1);
  });

  it("sends a read that does not ask for retries once: a GET or LIST against a persistent 503", async () => {
    for (const [name, open] of stores) {
      const { fetch, requests } = scripted([status(503, "", { "retry-after": "1" })]);
      const store = open(fetch);
      await expect(store.get("k"), name).rejects.toBeInstanceOf(StoreError);
      expect(requests, name).toHaveLength(1);
      await expect(store.list("owners/"), name).rejects.toBeInstanceOf(StoreError);
      expect(requests, name).toHaveLength(2);
    }
  });

  it("recovers from a transient answer under the policy a store has by default", async () => {
    // No `retry` option: the policy the indexer's reads get in production, real waits and all.
    for (const [name, open] of stores) {
      const { fetch, requests } = scripted([status(503), status(200, "body", OK_HEADERS)]);
      const got = await open(fetch).get("k", { retry: true });
      expect(new TextDecoder().decode(got?.body), name).toBe("body");
      expect(requests, name).toHaveLength(2);
    }
  });

  it("S3: sends a GET again when the connection drops partway through the body", async () => {
    let calls = 0;
    const fetch = async () => {
      calls++;
      if (calls > 1) return new Response("whole body", { headers: { etag: '"e1"' } });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("whole"));
          controller.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
        },
      });
      return new Response(body, { headers: { etag: '"e1"' } });
    };
    const { retry } = scripted([]);
    const store = S3Store.fromUrl("s3://b", {
      endpoint: "http://s3.test",
      credentials: { accessKeyId: "AKID", secretAccessKey: "secret" },
      fetch,
      retry,
    });
    const got = await store.get("k", { retry: true });
    expect(new TextDecoder().decode(got?.body)).toBe("whole body");
    expect(calls).toBe(2);
  });
});

/** A store's default answer headers for an object, enough for each to read it. */
const OK_HEADERS = { etag: '"e1"', "x-goog-generation": "7" };

/** Each bucket store over `fetch`, with no `retry` option: the policy it has by default. */
const stores: [string, (fetch: Fetch) => Store][] = [
  [
    "S3",
    (fetch) =>
      S3Store.fromUrl("s3://b", {
        endpoint: "http://s3.test",
        credentials: { accessKeyId: "AKID", secretAccessKey: "secret" },
        fetch,
      }),
  ],
  [
    "GCS",
    (fetch) =>
      GcsStore.fromUrl("gs://b", {
        endpoint: "http://gcs.test",
        env: { STORAGE_EMULATOR_HOST: "x" },
        fetch,
      }),
  ],
  [
    "Azure",
    (fetch) =>
      AzureStore.fromUrl("az://c", {
        account: "acct",
        endpoint: "http://azure.test/acct",
        credentials: { accountKey: Buffer.from("k").toString("base64") },
        env: {},
        fetch,
      }),
  ],
];
