// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { fireEvent, waitFor, within } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import type { TuningView } from "../api/schemas"
import { createFakeHq, type FakeHq, urlOf } from "../test/fake-hq"
import { workCountsOf } from "../test/fake-work"
import {
  experimentFixture,
  factoryStatusFixture,
  needsYouFixture,
  promotionProposalFixture,
  proposalViewFixture,
  proposalFixture,
  tuningWorldFixture,
  workBoardFixture,
  workItemsFixture,
  emptyTuningFixture,
} from "../test/fixtures"
import { renderApp } from "../test/render"

type App = Awaited<ReturnType<typeof renderApp>>

const posts = (hq: FakeHq) => hq.sent.filter((s) => s.method !== "GET")
const navApprovals = (app: App) =>
  within(app.getByRole("navigation", { name: "Primary" })).getByRole("link", { name: /Approvals/ })

const HOSTILE = '<img src=x onerror="alert(1)">'

/**
 * The tuning world with its one experiment waiting for a founder (a widening one: attempts per day
 * 40 to 50, every guardrail held) and a promotion pending, with outside text in the promotion.
 */
function waiting(): ReturnType<typeof tuningWorldFixture> {
  const world = tuningWorldFixture()
  const tuning: TuningView = {
    ...world.tuning,
    experiments: [
      experimentFixture({
        status: "awaiting_founder",
        label: "Waiting for a founder",
        tone: "attention",
        awaitingFounder: true,
        widening: true,
        changeText: "attempts.perDay 40 to 50",
        guardrails: [
          { id: "changeFailRate", text: "Change failure rate under 10%", state: "within" },
          { id: "stillResolved24h", text: "Still resolved after 24 h over 85%", state: "within" },
        ],
      }),
    ],
    proposals: [promotionProposalFixture({ title: HOSTILE, evidence: HOSTILE })],
    changeLog: world.tuning.changeLog.map((entry) => ({
      ...entry,
      changes: [{ path: "attempts.perDay", before: 40, after: 50 }],
    })),
  }
  const autonomy = structuredClone(world.autonomy)
  autonomy.policy.attempts.perDay = 50
  return {
    ...world,
    tuning,
    autonomy,
    tuningExperiments: {
      "exp-1": {
        changes: [{ path: "attempts.perDay", before: 40, after: 50 }],
        appliedVersion: 1,
        endedVersion: null,
      },
    },
    policyChanges: world.policyChanges.map((entry) => ({
      ...entry,
      changes: [{ path: "attempts.perDay", before: 40, after: 50 }],
    })),
  }
}

const section = async (app: App) => {
  const region = await app.findByRole("region", { name: /Tuning decisions/ })
  await waitFor(() => expect(within(region).queryByText(/^Loading /)).toBeNull())
  return region
}

function boardOfFour() {
  const base = workBoardFixture()
  const needsYou = [...base.needsYou, needsYouFixture("stuck_attempt")]
  return { ...base, needsYou, stats: { ...base.stats, needsYou: needsYou.length } }
}

describe("Approvals: tuning decisions", () => {
  it("Approvals shows proposals, pipeline, design reviews and, below them, Tuning decisions", async () => {
    const hq = createFakeHq({
      ...waiting(),
      proposals: [proposalFixture({ id: "p-1", title: "Tone of voice" })],
    })
    const app = await renderApp({ path: "/app/approvals", hq })
    await app.findByRole("article", { name: "Tone of voice" })
    const tuning = await section(app)
    const order = [
      app.getByRole("region", { name: /Needs you/ }),
      await app.findByRole("region", { name: /From the pipeline/ }),
      await app.findByRole("region", { name: /Design reviews/ }),
      tuning,
      app.getByRole("region", { name: /Recently decided/ }),
    ]
    for (let i = 0; i < order.length - 1; i++) {
      expect(
        (order[i] as HTMLElement).compareDocumentPosition(order[i + 1] as HTMLElement) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
    }
    expect(within(tuning).getAllByRole("article")).toHaveLength(2)
    await expectNoA11yViolations(app.container.innerHTML)
  })

  it("lists only what waits for a founder: a running trial and a tuner's experiment proposal are not cards", async () => {
    const world = waiting()
    world.tuning.experiments.unshift(
      experimentFixture({ id: "exp-2", number: 2, title: "Running" }),
    )
    world.tuningExperiments["exp-2"] = {
      changes: [{ path: "attempts.perItem", before: 3, after: 2 }],
      appliedVersion: 1,
      endedVersion: null,
    }
    world.autonomy.policy.attempts.perItem = 2
    world.tuning.proposals.push(proposalViewFixture())
    const hq = createFakeHq(world)
    const app = await renderApp({ path: "/app/approvals", hq })
    const region = await section(app)
    expect(region.querySelector("h2")?.textContent).toBe("Tuning decisions2")
    expect(within(region).queryByText(/Running · keep or revert/)).toBeNull()
    expect(within(region).queryByText(/Allow 2 attempts per item/)).toBeNull()
  })

  it("the badge is 3 + 4 + 1 + 2 = 10 and 99+ above 99", async () => {
    const hq = createFakeHq({
      ...waiting(),
      workBoard: boardOfFour(),
      factoryStatus: factoryStatusFixture({
        pendingProposals: 3,
        work: workCountsOf(boardOfFour(), workItemsFixture()),
        designs: { waitingForYou: 1 },
        tuning: { waitingForYou: 2 },
      }),
    })
    const app = await renderApp({ path: "/app/approvals", hq })
    await waitFor(() => expect(navApprovals(app).textContent).toBe("Approvals10"))
    app.unmount()

    const many = createFakeHq({
      factoryStatus: factoryStatusFixture({
        pendingProposals: 96,
        work: null,
        designs: { waitingForYou: 1 },
        tuning: { waitingForYou: 2 },
      }),
    })
    const big = await renderApp({ path: "/app/digest", hq: many })
    await waitFor(() => expect(navApprovals(big).textContent).toBe("Approvals99"))
    many.state.factoryStatus = factoryStatusFixture({
      pendingProposals: 97,
      work: null,
      designs: { waitingForYou: 1 },
      tuning: { waitingForYou: 2 },
    })
    await big.queryClient.invalidateQueries({ queryKey: ["factory-status"] })
    await waitFor(() => expect(navApprovals(big).textContent).toBe("Approvals99+"))
  })

  it("a failing tuning read shows an error block only in its section", async () => {
    const hq = createFakeHq({ proposals: [proposalFixture({ id: "p-1", title: "Tone of voice" })] })
    const real = hq.fetch
    hq.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (urlOf(input).startsWith("/v1/tuning")) {
        return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "boom" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        })
      }
      return real(input, init)
    }) as typeof fetch
    const app = await renderApp({ path: "/app/approvals", hq })
    await app.findByRole("article", { name: "Tone of voice" })
    const region = await section(app)
    expect((await within(region).findByRole("alert")).textContent).toContain("hq had a problem")
    expect(within(app.getByRole("region", { name: /Needs you/ })).queryByRole("alert")).toBeNull()
    for (const name of [/From the pipeline/, /Design reviews/]) {
      const other = await app.findByRole("region", { name })
      await waitFor(() => expect(within(other).queryByText(/^Loading /)).toBeNull())
      expect(within(other).queryByRole("alert")).toBeNull()
    }
  })

  it("Keep is one POST and the card leaves; a 409 says already decided", async () => {
    const hq = createFakeHq(waiting())
    const app = await renderApp({ path: "/app/approvals", hq })
    const region = await section(app)
    const card = await within(region).findByRole("article", {
      name: "Fewer attempts a day · keep or revert",
    })
    fireEvent.click(within(card).getByRole("button", { name: "Keep" }))
    expect(posts(hq)).toEqual([])
    // A double click on the confirmation sends one request.
    fireEvent.click(within(card).getByRole("button", { name: "Keep the widening" }))
    fireEvent.click(within(card).getByRole("button", { name: "Keep the widening" }))
    await waitFor(() =>
      expect(within(region).queryByRole("article", { name: /keep or revert/ })).toBeNull(),
    )
    expect(posts(hq).map((p) => `${p.method} ${p.path}`)).toEqual([
      "POST /v1/experiments/exp-1/decision",
    ])
    expect(posts(hq)[0]?.body).toMatchObject({ decision: "keep" })
    expect(
      within(region).getByRole("article", { name: "GitHub issues · earned autonomy" }),
    ).toBeTruthy()

    app.unmount()
    // A second founder decided the other card first: hq answers 409 and the card says so.
    const other = createFakeHq(waiting())
    const second = await renderApp({ path: "/app/approvals", hq: other })
    const r2 = await section(second)
    const c2 = await within(r2).findByRole("article", { name: /keep or revert/ })
    other.state.nextError = {
      status: 409,
      body: {
        error: {
          code: "CONFLICT",
          message: "Experiment #1 is kept: only one waiting for a founder can be kept",
        },
      },
    }
    fireEvent.click(within(c2).getByRole("button", { name: "Keep" }))
    fireEvent.click(within(c2).getByRole("button", { name: "Keep the widening" }))
    expect((await within(c2).findByRole("alert")).textContent).toBe(
      "Already decided. Refresh to see the result.",
    )
  })

  it("Decline is one POST with the decline decision", async () => {
    const hq = createFakeHq(waiting())
    const app = await renderApp({ path: "/app/approvals", hq })
    const region = await section(app)
    const promo = await within(region).findByRole("article", { name: /earned autonomy/ })
    fireEvent.click(within(promo).getByRole("button", { name: "Decline" }))
    await waitFor(() =>
      expect(within(region).queryByRole("article", { name: /earned autonomy/ })).toBeNull(),
    )
    expect(posts(hq)).toHaveLength(1)
    expect(posts(hq)[0]?.path).toBe("/v1/tuning/proposals/proposal-promo-1/decision")
    expect(posts(hq)[0]?.body).toMatchObject({ decision: "decline" })
  })

  it("Approve promotion asks first, then sends one promote and the card leaves", async () => {
    const hq = createFakeHq(waiting())
    const app = await renderApp({ path: "/app/approvals", hq })
    const region = await section(app)
    const promo = await within(region).findByRole("article", { name: /earned autonomy/ })
    fireEvent.click(within(promo).getByRole("button", { name: "Approve promotion" }))
    expect(posts(hq)).toEqual([])
    fireEvent.click(within(promo).getByRole("button", { name: "Promote" }))
    fireEvent.click(within(promo).getByRole("button", { name: "Promote" }))
    await waitFor(() =>
      expect(within(region).queryByRole("article", { name: /earned autonomy/ })).toBeNull(),
    )
    expect(posts(hq)).toHaveLength(1)
    expect(posts(hq)[0]?.path).toBe("/v1/tuning/proposals/proposal-promo-1/decision")
    expect(posts(hq)[0]?.body).toMatchObject({ decision: "promote" })
  })

  it("Revert is one POST with the revert decision and the card leaves", async () => {
    const hq = createFakeHq(waiting())
    const app = await renderApp({ path: "/app/approvals", hq })
    const region = await section(app)
    const card = await within(region).findByRole("article", { name: /keep or revert/ })
    fireEvent.click(within(card).getByRole("button", { name: "Revert" }))
    await waitFor(() =>
      expect(within(region).queryByRole("article", { name: /keep or revert/ })).toBeNull(),
    )
    expect(posts(hq)).toHaveLength(1)
    expect(posts(hq)[0]?.path).toBe("/v1/experiments/exp-1/decision")
    expect(posts(hq)[0]?.body).toMatchObject({ decision: "revert" })
  })

  it("a promotion the ladder blocks cannot be approved, and says why", async () => {
    const world = waiting()
    world.tuning.ladder = world.tuning.ladder.map((l) =>
      l.cls === "github_issue" ? { ...l, blockedBy: "founder_decision" as const } : l,
    )
    const hq = createFakeHq(world)
    const app = await renderApp({ path: "/app/approvals", hq })
    const promo = await within(await section(app)).findByRole("article", {
      name: /earned autonomy/,
    })
    expect(
      (within(promo).getByRole("button", { name: "Approve promotion" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(promo.textContent).toContain("Waiting for a founder decision")
    expect(promo.textContent).toContain(
      "Recorded: applies when the founders decide autonomous starts",
    )
  })

  it("a non-founder sees the explanation, not the cards", async () => {
    const hq = createFakeHq({ ...waiting(), caller: "non-founder" })
    const app = await renderApp({ path: "/app/approvals", hq })
    expect(await app.findByText("Founders only")).toBeTruthy()
    expect(app.queryByRole("region", { name: /Tuning decisions/ })).toBeNull()
    expect(app.queryByRole("button", { name: /Keep|Revert|Approve promotion/ })).toBeNull()
    expect(hq.sent.some((s) => s.path.startsWith("/v1/tuning"))).toBe(false)
  })

  it("no write on load", async () => {
    const hq = createFakeHq(waiting())
    const app = await renderApp({ path: "/app/approvals", hq })
    await section(app)
    expect(hq.sent.filter((s) => s.path === "/v1/tuning")).toHaveLength(1)
    fireEvent.focus(window)
    fireEvent(document, new Event("visibilitychange"))
    await app.queryClient.invalidateQueries({ queryKey: ["tuning"] })
    expect(posts(hq)).toEqual([])
  })

  it("no inline style", async () => {
    const app = await renderApp({ path: "/app/approvals", hq: createFakeHq(waiting()) })
    await section(app)
    expect(app.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(app.container.innerHTML)
  })

  it("with nothing waiting the section says so", async () => {
    const hq = createFakeHq({ tuning: emptyTuningFixture() })
    const app = await renderApp({ path: "/app/approvals", hq })
    const region = await section(app)
    expect(within(region).getByText("Nothing from Tuning waits for you")).toBeTruthy()
  })
})
