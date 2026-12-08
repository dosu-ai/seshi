import { describe, expect, it } from "vitest";
import { LOG_BODY, readLogsExportRequest } from "./logs";

const s = (key: string, value: string) => ({ key, value: { stringValue: value } });
const request = (...logRecords: unknown[]) => ({
  resourceLogs: [
    {
      resource: { attributes: [s("service.name", "claude-code")] },
      scopeLogs: [{ scope: { name: "com.anthropic.claude_code.events" }, logRecords }],
    },
  ],
});

describe("readLogsExportRequest", () => {
  it("reads each record as a span with no duration, named by its event", () => {
    const { groups, rejected } = readLogsExportRequest(
      request(
        { timeUnixNano: "1793527200000000000", body: { stringValue: "claude_code.user_prompt" } },
        { time_unix_nano: "1793527201000000000", event_name: "gen_ai.choice" },
        {
          observedTimeUnixNano: "1793527202000000000",
          body: { stringValue: "a free-text line" },
          attributes: [s("event.name", "tool_result")],
        },
      ),
    );
    expect(rejected).toBe(0);
    const spans = groups[0]?.spans ?? [];
    expect(spans.map((sp) => sp.name)).toEqual([
      "claude_code.user_prompt",
      "gen_ai.choice",
      "tool_result",
    ]);
    expect(spans[0]).toMatchObject({
      startTimeUnixNano: "1793527200000000000",
      endTimeUnixNano: "1793527200000000000",
      scope: { name: "com.anthropic.claude_code.events" },
    });
    expect(spans[2]?.attributes).toContainEqual(s(LOG_BODY, "a free-text line"));
    expect(spans[0]?.attributes).toBeUndefined();
    expect(groups[0]?.resource).toEqual([s("service.name", "claude-code")]);
  });

  it("gives one process's records one trace, and a record joined to a span that span", () => {
    const { groups } = readLogsExportRequest(
      request(
        { timeUnixNano: "1", body: { stringValue: "a" } },
        { timeUnixNano: "2", body: { stringValue: "b" } },
        {
          timeUnixNano: "3",
          body: { stringValue: "c" },
          traceId: "5e2f8a1b3c4d4e5f8a9b0c1d2e3f4a5b",
          spanId: "a000000000000001",
        },
      ),
    );
    const [a, b, c] = groups[0]?.spans ?? [];
    expect(a?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(b?.traceId).toBe(a?.traceId);
    expect(c).toMatchObject({
      traceId: "5e2f8a1b3c4d4e5f8a9b0c1d2e3f4a5b",
      parentSpanId: "a000000000000001",
    });
    expect(c?.spanId).not.toBe("a000000000000001");
  });

  it("gives a record sent again the same span id, and another record another", () => {
    const record = { timeUnixNano: "1", body: { stringValue: "x" }, attributes: [s("k", "v")] };
    const once = readLogsExportRequest(request(record)).groups[0]?.spans[0];
    const again = readLogsExportRequest(request(record)).groups[0]?.spans[0];
    const other = readLogsExportRequest(request({ ...record, attributes: [s("k", "w")] })).groups[0]
      ?.spans[0];
    expect(again?.spanId).toBe(once?.spanId);
    expect(other?.spanId).not.toBe(once?.spanId);
  });

  it("rejects a record with no time, and reads an error's severity as an error", () => {
    const { groups, rejected, reason } = readLogsExportRequest(
      request(
        { body: { stringValue: "x" } },
        { timeUnixNano: "5", severityText: "ERROR", body: { stringValue: "y" } },
      ),
    );
    expect(rejected).toBe(1);
    expect(reason).toBe("a log record has no timeUnixNano");
    expect(groups[0]?.spans[0]?.status).toEqual({ code: 2 });
    const numbered = readLogsExportRequest(
      request(
        { timeUnixNano: "6", severityNumber: 17, body: { stringValue: "z" } },
        { timeUnixNano: "7", severityNumber: "SEVERITY_NUMBER_FATAL", body: { stringValue: "w" } },
        { timeUnixNano: "8", severityNumber: 9, body: { stringValue: "v" } },
      ),
    ).groups[0]?.spans;
    expect(numbered?.map((sp) => sp.status)).toEqual([{ code: 2 }, { code: 2 }, undefined]);
  });

  it("refuses a body that is not an object", () => {
    expect(() => readLogsExportRequest("x")).toThrow("ExportLogsServiceRequest");
  });
});
