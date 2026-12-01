import { describe, expect, it } from "vitest"

import {
  type DesignExtension,
  DESIGN_CONTENT_MAX_BYTES,
  DESIGN_DIR,
  DESIGN_EXTENSIONS,
  designBranch,
  designPath,
  parseDesignBranch,
} from "./constants"
import { commentState, designStatus } from "./status"

// Phase 6 Task 8: the pure design rules. A design's status is derived from facts, never stored.

const t = (hhmm: string) => new Date(`2030-01-01T${hhmm}:00Z`)
const base = {
  versions: 3,
  newestVersionAt: t("09:00"),
  revisionRequestedAt: null,
  accepted: null,
  openComments: 0,
}

describe("designStatus", () => {
  it("rule 1: an accepted version reads accepted, with merge pending until it merges", () => {
    const accepted = { versionNumber: 2, at: t("10:00"), merged: false }
    expect(designStatus({ ...base, accepted })).toEqual({
      state: "accepted",
      label: "v2 accepted · merge pending",
      tone: "teal",
    })
    expect(designStatus({ ...base, accepted: { ...accepted, merged: true } })).toEqual({
      state: "accepted",
      label: "accepted",
      tone: "teal",
    })
  })

  it("rule 1 holds when a revision was requested at the same instant or before the acceptance", () => {
    const accepted = { versionNumber: 3, at: t("10:00"), merged: true }
    expect(designStatus({ ...base, accepted, revisionRequestedAt: t("10:00") }).state).toBe(
      "accepted",
    )
    expect(designStatus({ ...base, accepted, revisionRequestedAt: t("09:30") }).state).toBe(
      "accepted",
    )
  })

  it("a design accepted at 10:00 and a request at 11:00 is agent drafting v4 with three versions", () => {
    expect(
      designStatus({
        ...base,
        accepted: { versionNumber: 3, at: t("10:00"), merged: false },
        revisionRequestedAt: t("11:00"),
      }),
    ).toEqual({ state: "drafting", label: "agent drafting v4", tone: "blue" })
  })

  it("rule 2: no version is agent drafting v1, whatever else is set", () => {
    const drafting = { state: "drafting", label: "agent drafting v1", tone: "blue" }
    expect(designStatus({ ...base, versions: 0, newestVersionAt: null, openComments: 2 })).toEqual(
      drafting,
    )
    expect(
      designStatus({
        ...base,
        versions: 0,
        newestVersionAt: null,
        revisionRequestedAt: t("08:00"),
      }),
    ).toEqual(drafting)
  })

  it("rule 3: a request after the newest version is agent drafting v<versions + 1>", () => {
    expect(designStatus({ ...base, revisionRequestedAt: t("09:01") })).toEqual({
      state: "drafting",
      label: "agent drafting v4",
      tone: "blue",
    })
  })

  it("rule 3 does not apply to a request at or before the newest version", () => {
    expect(designStatus({ ...base, revisionRequestedAt: t("09:00") }).state).toBe("in_review")
    expect(designStatus({ ...base, revisionRequestedAt: t("08:00") }).state).toBe("in_review")
  })

  it("rule 4: in review, with the open count only when there is one", () => {
    expect(designStatus({ ...base, openComments: 1 })).toEqual({
      state: "in_review",
      label: "v3 in review · 1 open",
      tone: "amber",
    })
    expect(designStatus({ ...base, versions: 2 })).toEqual({
      state: "in_review",
      label: "v2 in review",
      tone: "amber",
    })
  })

  it("the mock's four files", () => {
    const labels = [
      designStatus({ ...base, openComments: 1 }).label,
      designStatus({
        ...base,
        versions: 1,
        accepted: { versionNumber: 1, at: t("10:00"), merged: true },
      }).label,
      designStatus({ ...base, versions: 0, newestVersionAt: null }).label,
      designStatus({
        ...base,
        versions: 2,
        accepted: { versionNumber: 2, at: t("10:00"), merged: true },
      }).label,
    ]
    expect(labels).toEqual(["v3 in review · 1 open", "accepted", "agent drafting v1", "accepted"])
  })
})

describe("commentState", () => {
  const reply = (author: "person" | "agent", asksFounder: boolean) => ({ author, asksFounder })
  it("resolved wins over any reply", () => {
    expect(commentState({ status: "resolved", lastReply: reply("agent", true) })).toBe("resolved")
    expect(commentState({ status: "resolved", lastReply: null })).toBe("resolved")
  })
  it("open with the last reply by the agent asking is waiting_for_you", () => {
    expect(commentState({ status: "open", lastReply: reply("agent", true) })).toBe(
      "waiting_for_you",
    )
  })
  it("open with the last reply by the agent not asking is open", () => {
    expect(commentState({ status: "open", lastReply: reply("agent", false) })).toBe("open")
  })
  it("open with a person reply is open, even one flagged as asking", () => {
    expect(commentState({ status: "open", lastReply: reply("person", false) })).toBe("open")
    expect(commentState({ status: "open", lastReply: reply("person", true) })).toBe("open")
  })
  it("open with no reply is open", () => {
    expect(commentState({ status: "open", lastReply: null })).toBe("open")
  })
})

describe("the branch convention", () => {
  it("parses agent/design-<slug>-v<N>", () => {
    expect(parseDesignBranch("agent/design-onboarding-checklist-v3")).toEqual({
      slug: "onboarding-checklist",
      version: 3,
    })
    expect(parseDesignBranch("factory.bot_1/design-x-v12")).toEqual({ slug: "x", version: 12 })
  })
  it.each([
    "factory/design-x-v0",
    "design-x-v1",
    "agent/design-X-v1",
    "agent/x/design-x-v1",
    "agent/design-x-v01",
    "agent/design--x-v1",
    "agent/design-x--y-v1",
    "agent/design-x-v1\n",
    "agent/design-x-v1/extra",
    "/design-x-v1",
    "agent/design-x-vx",
    "agent/design-x-v1.5",
    "agent/design-../x-v1",
    "",
  ])("refuses %j", (ref) => {
    expect(parseDesignBranch(ref)).toBeNull()
  })

  it("a prefix of dots still parses: the recorder refuses it, not the parser", () => {
    // Task 9's recordVersion only accepts designBranch(<configured prefix>, slug, next number).
    expect(parseDesignBranch("../design-x-v1")).toEqual({ slug: "x", version: 1 })
  })

  it("designBranch builds what parseDesignBranch reads back", () => {
    expect(designBranch("agent/", "onboarding-checklist", 3)).toBe(
      "agent/design-onboarding-checklist-v3",
    )
    expect(parseDesignBranch(designBranch("agent/", "a-b-c", 10))).toEqual({
      slug: "a-b-c",
      version: 10,
    })
  })
  it("designBranch refuses a bad slug or number", () => {
    expect(() => designBranch("agent/", "../x", 1)).toThrow()
    expect(() => designBranch("agent/", "X", 1)).toThrow()
    expect(() => designBranch("agent/", "x", 0)).toThrow()
    expect(() => designBranch("agent/", "x", 1.5)).toThrow()
  })
})

describe("the path and the constants", () => {
  it("designPath is design/<slug>.<ext>", () => {
    expect(designPath("onboarding-checklist", "html")).toBe("design/onboarding-checklist.html")
    expect(designPath("x", "svg")).toBe("design/x.svg")
    expect(designPath("x", "md")).toBe("design/x.md")
  })
  it("designPath refuses a slug that would leave the directory and an unknown extension", () => {
    for (const slug of ["../x", "a/b", "", "X", "x.", ".x", "-x", "x-", "a..b"]) {
      expect(() => designPath(slug, "html"), slug).toThrow()
    }
    expect(() => designPath("x", "exe" as DesignExtension)).toThrow()
  })
  it("pins the vocabulary", () => {
    expect(DESIGN_DIR).toBe("design")
    expect(DESIGN_EXTENSIONS).toEqual(["html", "svg", "md"])
    expect(DESIGN_CONTENT_MAX_BYTES).toBe(200_000)
  })
})
