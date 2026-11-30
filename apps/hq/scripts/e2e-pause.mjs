// What the hq e2e journeys may do about a pause they find at the end of a run. A pause is a founder's
// kill switch: automation lifts only a pause that is provably its own, by the note it was made with
// and by when it began, and reports (never lifts) any other.

/** The note `apps/hq/scripts/seed-autonomy.mjs` gives the one pause it makes (and resumes at once). */
export const SEED_PAUSE_NOTE = "Seeded for the screenshots: a pause"

/**
 * `pause` is `get_autonomy_policy.pause` (`paused`, `since`, `note`). `own.notes` are the notes this
 * run's own pauses carry; `own.notBefore` is when the run began. Returns what the cleanup does:
 * `none` (not paused), `resume` (the pause carries one of this run's notes and began after the run
 * did), or `report` (anything else: a founder's pause, left in place, with the message to fail the
 * run with).
 */
export function pauseVerdict(pause, own) {
  if (!pause || pause.paused !== true) return { action: "none" }
  const mine =
    typeof pause.note === "string" &&
    pause.note !== "" &&
    own.notes.includes(pause.note) &&
    typeof pause.since === "string" &&
    Date.parse(pause.since) >= own.notBefore.getTime()
  if (mine) return { action: "resume" }
  return {
    action: "report",
    message: `agents are paused and the pause is not this run's (note ${JSON.stringify(pause.note ?? null)}, since ${pause.since ?? "unknown"}): it is left in place; resume it from Runner and policy when it should end`,
  }
}
