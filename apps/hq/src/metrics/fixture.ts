// The fixed fixture the metric tests share (Tasks 2-6 and 13): six items over one week, with the
// clock passed in `now`. Pure data: it reads no clock. Cost is in units (4 decimals: 2_0000 = $2).
// Transitions follow Phase 4's table (work/machine.ts). For a `window_closed` event `reason` is the
// window status (passed | failed | stopped): Task 5's loader maps it from Phase 4's `detail.status`
// (data/decisions.ts writes reason null). Investigate attempts intentionally carry no cost and no
// run (costUnits null), so Task 5 inserts no run for them.
import type { GoalView, SdlcFacts } from "./types"

type Event = SdlcFacts["events"][number]
type Attempt = SdlcFacts["attempts"][number]

/** "2032-01-03" + "09:00" as a UTC Date. */
const at = (day: string, hm: string) => new Date(`2032-01-${day}T${hm}:00.000Z`)

const NOW = new Date("2032-01-08T12:30:00.000Z")

function transition(
  itemId: string,
  when: Date,
  fromState: Event["fromState"],
  toState: Event["toState"],
  reason: string,
  actor: Event["actor"] = "agent",
): Event {
  return { itemId, at: when, kind: "transition", fromState, toState, actor, reason }
}

function founderEvent(itemId: string, when: Date, kind: Event["kind"]): Event {
  return { itemId, at: when, kind, fromState: null, toState: null, actor: "founder", reason: null }
}

function windowClosed(itemId: string, when: Date, status: "passed" | "failed"): Event {
  return {
    itemId,
    at: when,
    kind: "window_closed",
    fromState: null,
    toState: null,
    actor: "system",
    reason: status,
  }
}

function attempt(
  id: string,
  itemId: string,
  number: number,
  kind: Attempt["kind"],
  result: Attempt["result"],
  startedAt: Date,
  finishedAt: Date,
  costUnits: number | null = null,
): Attempt {
  return {
    id,
    itemId,
    kind,
    result,
    number,
    startedAt,
    finishedAt,
    reviewerVerdict: kind === "fix" ? (result === "approved" ? "approve" : "reject") : null,
    costUnits,
    costEstimated: false,
  }
}

// The first stretch every triaged item shares: signal -> triage -> plan -> attempt -> review.
function pipeline(
  id: string,
  day: string,
  t: { triage: string; plan: string; attempt: string; review: string },
): Event[] {
  return [
    transition(id, at(day, t.triage), "signal", "triage", "ingested", "system"),
    transition(id, at(day, t.plan), "triage", "plan", "investigation_started"),
    transition(id, at(day, t.attempt), "plan", "attempt", "fix_started"),
    transition(id, at(day, t.review), "attempt", "review", "pull_request_opened"),
  ]
}

// Phase 4's table: the agent merges review -> deploy; the system moves deploy -> verify after the
// grace and verify -> done when the window passes.
const merged = (id: string, when: Date) =>
  transition(id, when, "review", "deploy", "pull_request_merged", "agent")

const verifying = (id: string, when: Date) =>
  transition(id, when, "deploy", "verify", "deploy_grace_elapsed", "system")

const done = (id: string, when: Date) =>
  transition(id, when, "verify", "done", "window_passed", "system")

const item = (
  number: number,
  source: SdlcFacts["items"][number]["source"],
  createdAt: Date,
): SdlcFacts["items"][number] => ({
  id: `FAC-${number}`,
  number,
  source,
  createdAt,
  mergedByPolicy: false,
})

export function sdlcFixture(): { facts: SdlcFacts; now: Date } {
  const goal: GoalView = {
    id: "goal-1",
    name: "Fix most signals without a founder",
    metric: {
      label: "Items done",
      unit: "%",
      baseline: 0,
      target: 80,
      source: "items_done",
      current: 50,
      currentAt: null,
    },
    state: "active",
    progressPct: 62,
    specs: [],
    items: { linked: 4, done: 2, inFlight: 2 },
    createdAt: at("01", "08:00").toISOString(),
    updatedAt: at("07", "08:00").toISOString(),
  }

  const items: SdlcFacts["items"] = [
    item(1, "github_issue", at("03", "09:00")),
    item(2, "ci_failure", at("03", "10:00")),
    item(3, "github_issue", at("03", "11:00")),
    item(4, "github_issue", at("04", "08:00")),
    item(5, "manual", at("05", "08:00")),
    item(6, "ci_failure", at("05", "09:00")),
  ]

  const events: Event[] = [
    // FAC-1: merged on a founder's approval, done the same day.
    ...pipeline("FAC-1", "03", {
      triage: "09:02",
      plan: "09:05",
      attempt: "09:08",
      review: "09:30",
    }),
    founderEvent("FAC-1", at("03", "09:46"), "merge_approved"),
    merged("FAC-1", at("03", "09:47")),
    verifying("FAC-1", at("03", "10:02")),
    done("FAC-1", at("03", "16:02")),
    windowClosed("FAC-1", at("03", "16:02"), "passed"),

    // FAC-2: first fix rejected, second approved, merged, done, then a recurrence a day later.
    ...pipeline("FAC-2", "03", {
      triage: "10:01",
      plan: "10:03",
      attempt: "10:05",
      review: "10:30",
    }),
    merged("FAC-2", at("03", "10:40")),
    verifying("FAC-2", at("03", "10:55")),
    done("FAC-2", at("03", "17:00")),
    windowClosed("FAC-2", at("03", "17:00"), "passed"),
    transition("FAC-2", at("05", "10:00"), "done", "reopened", "recurrence", "system"),

    // FAC-3: merged, then the contract failed; fixed and merged again; its window failed.
    ...pipeline("FAC-3", "03", {
      triage: "11:01",
      plan: "11:03",
      attempt: "11:10",
      review: "12:00",
    }),
    merged("FAC-3", at("03", "12:30")),
    verifying("FAC-3", at("03", "12:45")),
    transition("FAC-3", at("03", "14:00"), "verify", "reopened", "contract_failed", "system"),
    windowClosed("FAC-3", at("03", "14:00"), "failed"),
    // A legal second cycle: retriaged, planned, attempted, reviewed and merged again.
    transition("FAC-3", at("03", "14:01"), "reopened", "triage", "retriaged", "system"),
    transition("FAC-3", at("03", "14:05"), "triage", "plan", "investigation_started"),
    transition("FAC-3", at("03", "14:10"), "plan", "attempt", "fix_started"),
    transition("FAC-3", at("03", "15:20"), "attempt", "review", "pull_request_opened"),
    merged("FAC-3", at("03", "15:30")),
    verifying("FAC-3", at("03", "15:45")),

    // FAC-4: triaged and planned, investigated, then a founder stopped it.
    transition("FAC-4", at("04", "08:02"), "signal", "triage", "ingested", "system"),
    transition("FAC-4", at("04", "08:10"), "triage", "plan", "investigation_started"),
    transition("FAC-4", at("04", "08:30"), "plan", "stopped", "stopped", "founder"),

    // FAC-6: merged on a founder's approval, done.
    ...pipeline("FAC-6", "05", {
      triage: "09:01",
      plan: "09:04",
      attempt: "09:10",
      review: "09:50",
    }),
    founderEvent("FAC-6", at("05", "10:39"), "merge_approved"),
    merged("FAC-6", at("05", "10:40")),
    verifying("FAC-6", at("05", "10:55")),
    done("FAC-6", at("05", "17:00")),
    windowClosed("FAC-6", at("05", "17:00"), "passed"),
  ]

  const attempts: Attempt[] = [
    attempt(
      "a-1-inv",
      "FAC-1",
      1,
      "investigate",
      "investigated",
      at("03", "09:04"),
      at("03", "09:08"),
    ),
    attempt("a-1-fix", "FAC-1", 2, "fix", "approved", at("03", "09:10"), at("03", "09:30"), 2_0000),

    attempt(
      "a-2-inv",
      "FAC-2",
      1,
      "investigate",
      "investigated",
      at("03", "10:06"),
      at("03", "10:10"),
    ),
    attempt(
      "a-2-fix1",
      "FAC-2",
      2,
      "fix",
      "rejected",
      at("03", "10:20"),
      at("03", "10:24"),
      1_0000,
    ),
    attempt("a-2-fix2", "FAC-2", 3, "fix", "approved", at("03", "10:26"), at("03", "10:30"), 5000),

    attempt(
      "a-3-inv",
      "FAC-3",
      1,
      "investigate",
      "investigated",
      at("03", "11:06"),
      at("03", "11:10"),
    ),
    attempt("a-3-fix1", "FAC-3", 2, "fix", "approved", at("03", "11:20"), at("03", "12:00")),
    attempt("a-3-fix2", "FAC-3", 3, "fix", "approved", at("03", "14:10"), at("03", "15:20")),

    attempt(
      "a-4-inv",
      "FAC-4",
      1,
      "investigate",
      "investigated",
      at("04", "08:12"),
      at("04", "08:20"),
    ),

    attempt(
      "a-6-inv",
      "FAC-6",
      1,
      "investigate",
      "investigated",
      at("05", "09:10"),
      at("05", "09:15"),
    ),
    attempt("a-6-fix", "FAC-6", 2, "fix", "approved", at("05", "09:20"), at("05", "09:50"), 5000),
  ]

  return {
    facts: {
      items,
      events,
      attempts,
      goals: [goal],
      connected: { sources: ["github_issue", "ci_failure", "manual"], deploys: false },
    },
    now: new Date(NOW),
  }
}
