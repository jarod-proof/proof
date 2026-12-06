// What each agent role did in the window (Task 4). Counted from the facts, read by their own rule:
// the triager by investigate attempts, the verifier by window_closed events (not by entries into
// verify), so the legal extra events (a retriage, a second cycle) do not inflate a count.
import { inWindow } from "./range"
import type { SdlcFacts, SdlcView } from "./types"

type Window = { from: Date; to: Date }

export function computeRoles(facts: SdlcFacts, window: Window): SdlcView["roles"] {
  const started = (a: SdlcFacts["attempts"][number]) =>
    a.startedAt !== null && inWindow(a.startedAt, window)

  const investigations = facts.attempts.filter((a) => a.kind === "investigate" && started(a))
  const fixedLater = new Set(facts.attempts.filter((a) => a.kind === "fix").map((a) => a.itemId))
  const wentOn = new Set(
    investigations.filter((a) => fixedLater.has(a.itemId)).map((a) => a.itemId),
  ).size

  const fixes = facts.attempts.filter((a) => a.kind === "fix" && started(a))
  const approved = fixes.filter((a) => a.result === "approved").length

  // A review is a finished fix attempt with a verdict; anything but an approval is a rejection.
  const reviews = facts.attempts.filter(
    (a) =>
      a.kind === "fix" &&
      a.reviewerVerdict !== null &&
      a.finishedAt !== null &&
      inWindow(a.finishedAt, window),
  )
  const rejected = reviews.filter((a) => a.reviewerVerdict !== "approve").length

  // The window status rides in `reason`.
  const closed = facts.events.filter((e) => e.kind === "window_closed" && inWindow(e.at, window))
  const failed = closed.filter((e) => e.reason === "failed").length
  const reverted = facts.events.filter(
    (e) => e.kind === "revert_requested" && inWindow(e.at, window),
  ).length

  return [
    {
      role: "triager",
      count: investigations.length,
      detail: [{ label: "Went on to a fix", count: wentOn }],
    },
    { role: "fixer", count: fixes.length, detail: [{ label: "Approved", count: approved }] },
    {
      role: "reviewer",
      count: reviews.length,
      detail: [{ label: "Not approved", count: rejected }],
    },
    {
      role: "verifier",
      count: closed.length,
      detail: [
        { label: "Failed", count: failed },
        { label: "Reverted", count: reverted },
      ],
    },
  ]
}
