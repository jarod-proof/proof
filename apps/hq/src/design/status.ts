// A design's status and a comment's state, derived from facts and never stored by hand.

export type DesignStatus =
  | { state: "accepted"; label: string; tone: "teal" }
  | { state: "drafting"; label: string; tone: "blue" }
  | { state: "in_review"; label: string; tone: "amber" }

export type CommentState = "open" | "waiting_for_you" | "resolved"

export interface DesignFacts {
  versions: number
  newestVersionAt: Date | null
  revisionRequestedAt: Date | null
  accepted: { versionNumber: number; at: Date; merged: boolean } | null
  openComments: number
}

/** The pinned rules, in order. A revision request after the acceptance reopens the design. */
export function designStatus(f: DesignFacts): DesignStatus {
  const { accepted, revisionRequestedAt } = f
  if (
    accepted &&
    (!revisionRequestedAt || revisionRequestedAt.getTime() <= accepted.at.getTime())
  ) {
    return {
      state: "accepted",
      label: accepted.merged ? "accepted" : `v${accepted.versionNumber} accepted · merge pending`,
      tone: "teal",
    }
  }
  if (f.versions === 0) return { state: "drafting", label: "agent drafting v1", tone: "blue" }
  if (
    revisionRequestedAt &&
    f.newestVersionAt &&
    revisionRequestedAt.getTime() > f.newestVersionAt.getTime()
  ) {
    return { state: "drafting", label: `agent drafting v${f.versions + 1}`, tone: "blue" }
  }
  return {
    state: "in_review",
    label:
      f.openComments > 0
        ? `v${f.versions} in review · ${f.openComments} open`
        : `v${f.versions} in review`,
    tone: "amber",
  }
}

/** Resolved wins; an open comment waits for the founder when the agent's last reply asks. */
export function commentState(c: {
  status: "open" | "resolved"
  lastReply: { author: "person" | "agent"; asksFounder: boolean } | null
}): CommentState {
  if (c.status === "resolved") return "resolved"
  if (c.lastReply?.author === "agent" && c.lastReply.asksFounder) return "waiting_for_you"
  return "open"
}
