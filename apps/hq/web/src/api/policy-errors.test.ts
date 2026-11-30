import { describe, expect, it } from "vitest"

import { errorFromReply, HqError, isUnreadablePolicy, unreadableVersion } from "./errors"
import { shouldRetryQuery } from "./query-client"

const reply = (status: number, error: Record<string, unknown>) =>
  errorFromReply(status, new Headers(), { error })

const UNREADABLE = "The stored policy is unreadable: version 7 does not match the policy shape"

describe("an error's hint", () => {
  it("is kept from hq's envelope so a refusal can name each field", () => {
    const e = reply(400, {
      code: "BAD_REQUEST",
      message: "Policy refused: autonomy.sentry: above the ceiling",
      hint: "autonomy.sentry: above the ceiling",
    })
    expect(e.kind).toBe("bad-request")
    expect(e.hint).toBe("autonomy.sentry: above the ceiling")
  })

  it("is null when hq sent none; a top-level hint (better-auth's body shape) is read too", () => {
    expect(reply(409, { code: "CONFLICT", message: "x" }).hint).toBeNull()
    expect(errorFromReply(403, new Headers(), { code: "X", message: "m", hint: "h" }).hint).toBe(
      "h",
    )
  })
})

describe("the unreadable stored policy", () => {
  const e = reply(500, { code: "INTERNAL", message: UNREADABLE, hint: "Save a repaired policy." })

  it("is a 500 whose message starts 'The stored policy is unreadable', and nothing else", () => {
    expect(isUnreadablePolicy(e)).toBe(true)
    expect(isUnreadablePolicy(reply(500, { code: "INTERNAL", message: "boom" }))).toBe(false)
    expect(isUnreadablePolicy(reply(403, { code: "FORBIDDEN", message: UNREADABLE }))).toBe(false)
    expect(isUnreadablePolicy(new Error(UNREADABLE))).toBe(false)
    expect(isUnreadablePolicy(null)).toBe(false)
  })

  it("names the stored version from hq's message; with none there is no version to repair", () => {
    expect(unreadableVersion(e)).toBe(7)
    expect(
      unreadableVersion(
        reply(500, {
          code: "INTERNAL",
          message: "The stored policy is unreadable: it is stored at version -1",
        }),
      ),
    ).toBeNull()
    expect(
      unreadableVersion(
        reply(500, { code: "INTERNAL", message: "The stored policy is unreadable: x" }),
      ),
    ).toBeNull()
    expect(
      unreadableVersion(reply(500, { code: "INTERNAL", message: "boom version 3" })),
    ).toBeNull()
  })

  it("is not asked again: the screen answers at once instead of retrying a 500 for seconds", () => {
    expect(shouldRetryQuery(0, e)).toBe(false)
    expect(shouldRetryQuery(0, reply(500, { code: "INTERNAL", message: "boom" }))).toBe(true)
    expect(shouldRetryQuery(0, new HqError({ kind: "unreachable", status: 0, message: "x" }))).toBe(
      true,
    )
  })
})
