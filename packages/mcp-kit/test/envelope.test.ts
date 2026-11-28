import { describe, expect, test } from "bun:test";
import { validate } from "@afw/schemas";
import {
  assertErrorEnvelope,
  isErrorEnvelope,
  makeErrorEnvelope,
} from "../src/envelope.ts";
import { failureOutcome } from "../src/outcome.ts";
import { readFixture, FAILING_DIR } from "./fixtures.ts";

describe("the one error envelope", () => {
  test("a complete envelope is built and validates", () => {
    const envelope = makeErrorEnvelope({
      code: "E_NOT_FOUND",
      message: "The file was not found.",
      remediation: "Check the path and try again.",
      retriable: false,
    });
    expect(validate("error-envelope", envelope).ok).toBe(true);
    expect(isErrorEnvelope(envelope)).toBe(true);
  });

  test("optional details are carried through", () => {
    const envelope = makeErrorEnvelope({
      code: "E_LIMIT",
      message: "Rate limited.",
      remediation: "Wait and retry.",
      retriable: true,
      details: { retryAfterSeconds: 30 },
    });
    expect(envelope.details).toEqual({ retryAfterSeconds: 30 });
  });

  test("a response missing remediation is rejected", () => {
    const missing = readFixture(FAILING_DIR, "envelope-missing-remediation.json");
    expect(validate("error-envelope", missing).ok).toBe(false);
    expect(() => assertErrorEnvelope(missing)).toThrow(/invalid error envelope/);
    expect(isErrorEnvelope(missing)).toBe(false);
  });

  test("an empty remediation string is rejected", () => {
    expect(() =>
      makeErrorEnvelope({
        code: "E_X",
        message: "x",
        remediation: "",
        retriable: false,
      }),
    ).toThrow(/invalid error envelope/);
  });

  test("a whitespace-only remediation is rejected by the kit (make and failure paths)", () => {
    const input = {
      code: "E_X",
      message: "x",
      remediation: "   ",
      retriable: false,
    } as const;
    // A blank remediation satisfies the schema's minLength but still leaves the
    // caller with no action, so the kit rejects it on both construction paths.
    expect(() => makeErrorEnvelope(input)).toThrow(/non-whitespace/);
    expect(() =>
      failureOutcome({
        code: "E_X",
        message: "x",
        remediation: "\t\n ",
        retriable: false,
      }),
    ).toThrow(/non-whitespace/);
  });
});
