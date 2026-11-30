import { describe, expect, it } from "vitest"

import { pauseVerdict, SEED_PAUSE_NOTE } from "../scripts/e2e-pause.mjs"

const START = new Date("2026-11-30T10:00:00.000Z")
const RUN_NOTE = "e2e hq-autonomy e2e/ready-abc"
const own = { notes: [SEED_PAUSE_NOTE, RUN_NOTE], notBefore: START }
const paused = (note: string | null, since = "2026-11-30T10:00:05.000Z") => ({
  paused: true,
  since,
  note,
})

// The e2e journeys clean up after themselves, but a pause is a founder's kill switch: they lift only
// a pause that is provably theirs (its note and its start), and say so loudly about any other.
describe("what the hq e2e does about a pause at the end of a run", () => {
  it("does nothing when agents are running", () => {
    expect(pauseVerdict({ paused: false, since: null, note: null }, own)).toEqual({
      action: "none",
    })
    expect(pauseVerdict(null, own)).toEqual({ action: "none" })
  })

  it("resumes the run's own pause: the browser's note, or the seed's", () => {
    expect(pauseVerdict(paused(RUN_NOTE), own)).toEqual({ action: "resume" })
    expect(pauseVerdict(paused(SEED_PAUSE_NOTE), own)).toEqual({ action: "resume" })
  })

  it("leaves a founder's pause made during the run in place and reports it", () => {
    for (const note of ["Stand down for the deploy", null, "", "e2e hq-autonomy e2e/ready-OTHER"]) {
      const verdict = pauseVerdict(paused(note), own)
      expect(verdict.action, String(note)).toBe("report")
      expect(verdict).toMatchObject({ message: expect.stringContaining("left in place") })
    }
  })

  it("does not resume a pause with the run's note that began before the run (a stale or copied one)", () => {
    const verdict = pauseVerdict(paused(RUN_NOTE, "2026-11-30T09:59:59.000Z"), own)
    expect(verdict.action).toBe("report")
    expect(pauseVerdict(paused(RUN_NOTE, "not a date"), own).action).toBe("report")
  })

  it("resumes nothing when the run made no pause of its own", () => {
    expect(pauseVerdict(paused(SEED_PAUSE_NOTE), { notes: [], notBefore: START }).action).toBe(
      "report",
    )
  })
})
