import { AccessDenied } from "@seshi/store";
import { describe, expect, it } from "vitest";
import { Refused } from "../cli/failures";
import { refusalOf, refusedMessage } from "./refusal";

describe("refusedMessage", () => {
  it("says when the check for a missing object failed, and why", () => {
    const unsettled = new AccessDenied("read", "owners/a/x.json", undefined, "aws-s3", "SlowDown");
    const refused = refusalOf(unsettled, "a");
    expect(refused).toBeInstanceOf(Refused);
    expect((refused as Refused).code).toBe("access_denied");
    expect((refused as Refused).message).toBe(
      "this key can't read its own folder owners/a/: check the key's permissions, and that serverless.owner matches the folder it may write (or the object is missing: checking which failed: SlowDown)",
    );
  });

  it("says nothing of a check when there was none to fail", () => {
    const plain = new AccessDenied("read", "owners/a/x.json", undefined, "aws-s3");
    expect(refusedMessage(plain, "a")).not.toContain("checking which failed");
  });
});
