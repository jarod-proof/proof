import { defineEval } from "eve/evals"
import { satisfies } from "eve/evals/expect"
import { ticketIdFor } from "../../agent/lib/intake/ticket.js"
import { autonomousForTicket } from "../../agent/lib/trust.js"
import { freshDay, hq, OFFLINE_TAG, probeEvents } from "../offline.js"

/**
 * Step 0 of the policy gate (`apps/agent` Task 6): what the implementer's CHILD session holds when it
 * pushes, proven on the real eve runtime (a real orchestrator session, the real `run_implementer`
 * workflow tool, a real child session whose `bash` tool the scripted model calls once).
 *
 * `requireRunningFix` (`lib/policy/gate.ts`) relies on three facts, and this eval is where they are
 * read, not assumed:
 * (a) the child's `ctx.session.parent.sessionId` is the wrapper's `ctx.session.id`;
 * (b) the child's `parent.callId` is the wrapper's `ctx.callId`, so `stationKey(parent)` is the
 *     attempt's `externalRef` (the fix attempt hq holds carries `<session>:<call>:implementer`);
 * (c) the child's `auth.current` is the parent's stamps (an unattended ticket run) or null, never
 *     another principal.
 * Every observation is also printed as one `child-session {...}` line of JSON.
 */

const REPO = "acme/widgets"
const stamp = Date.now()

/** One line of JSON per observation on stdout, for the record of this proof (decisions/a6-agent-gate.md). */
const note = (line: unknown): void => {
  process.stdout.write(`child-session ${JSON.stringify(line)}\n`)
}

interface BashSession {
  auth: Record<string, unknown> | null
  callId: string
  parent: { callId: string; rootSessionId: string; sessionId: string; turn: unknown } | null
  sessionId: string
}

export default defineEval({
  description:
    "The implementer's child session, on the real runtime: its parent is the wrapper's session and call (so the attempt's key is stationKey(parent)), and its auth is the parent's stamps or null, never another principal.",
  tags: [OFFLINE_TAG],
  async test(t) {
    await freshDay()
    const client = hq()
    const n = stamp
    const { itemId } = await client.recordSignal({
      source: "github_issue",
      externalId: `${REPO}#${n}:opened:child`,
      dedupeKey: `github-issue:${REPO}#${n}`,
      repo: REPO,
      title: "Totals ignore tax (child session)",
      summary: `GitHub issue #${n} opened by a maintainer`,
      payload: { number: n },
    })
    const externalId = `child-session-${n}`
    const ticketId = ticketIdFor("local-dev", externalId)
    // What a dispatcher's claim leaves, then an analysis: the item is in plan with a contract.
    const investigation = await client.startAttempt({
      itemId,
      kind: "investigate",
      externalRef: ticketId,
    })
    await client.finishAttempt({ attemptId: investigation.id, result: "investigated" })
    await client.setContract({
      itemId,
      items: [{ text: "Checkout totals include tax", verifier: { kind: "reviewer" } }],
    })

    const reply = await t.target.fetch("/intake/v1/tickets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "child-session",
        body: "[records-attempts:child] Fix the totals.",
        externalId,
      }),
    })
    const { sessionId } = (await reply.json()) as { sessionId: string }
    const turn = await t.target.attach(sessionId).nextTurn()
    t.check(
      turn.status,
      satisfies((s: string) => s === "completed", "the orchestrator's turn completed"),
    )

    const sessions = (await probeEvents())
      .filter((e) => e.event === "bash-session")
      .map((e) => e.detail as BashSession)
    const child = sessions[0]
    const item = await client.getWorkItem({ itemId })
    const fix = item.attemptList.find((a) => a.kind === "fix")
    const [wrapperSession, wrapperCall, station] = (fix?.externalRef ?? "").split(":")
    const expected = autonomousForTicket(ticketId, "local-dev")
    note({
      case: "intake-ticket",
      orchestratorSessionId: sessionId,
      attemptExternalRef: fix?.externalRef ?? null,
      childSessionId: child?.sessionId ?? null,
      childParent: child?.parent ?? null,
      childAuth: child?.auth ?? null,
      expectedParentAuth: expected,
    })
    t.check(
      sessions.length,
      satisfies((count: number) => count === 1, "the child's bash tool ran once"),
    )
    t.check(
      child,
      satisfies(
        (c: BashSession | undefined) => c !== undefined && c.sessionId !== sessionId,
        "the child has its own session id",
      ),
    )
    t.check(
      child?.parent?.sessionId,
      satisfies(
        (id: string | undefined) => id === sessionId && wrapperSession === sessionId,
        "(a) parent.sessionId is the wrapper's session id (the one in the attempt's key)",
      ),
    )
    t.check(
      child?.parent?.callId,
      satisfies(
        (id: string | undefined) =>
          id !== undefined && id === wrapperCall && station === "implementer",
        "(b) parent.callId is the wrapper's callId (the attempt's key is <session>:<call>:implementer)",
      ),
    )
    t.check(
      child?.auth,
      satisfies(
        (auth: Record<string, unknown> | null | undefined) =>
          auth === null || JSON.stringify(auth) === JSON.stringify(expected),
        "(c) the child's auth is the parent's stamps or null",
      ),
    )
  },
  timeoutMs: 300_000,
})
