import { test } from "@e2e-dev/web"
import { expect } from "e2e"

import {
  acceptanceSkip,
  agentClient,
  assertAppIsHq,
  claimRun,
  endIntent,
  errorCode,
  fakePlanner,
  founderClient,
  type IntentRun,
  openAppAsFounder,
  proposalById,
  specOf,
  workItemOf,
  workRepo,
} from "./support"

// Phase 6 acceptance on a deployed org: intent. A founder makes a goal and a spec in the browser
// (/app/intent), asks the agent to refine the spec, and `fakePlanner` (the agent's key, no model)
// answers THIS spec's request with a proposal: the spec's fields and one more step. The founder
// approves it in /app/approvals, /app/intent/<slug> shows the added step, and `Create 6 items` (the
// five steps and the one the fake added) sends ONE POST and makes six manual items in Triage on the
// synthetic repository `workRepo()`. Asking again (the button is now disabled, so the founder's own
// API call) makes none. The agent's key is refused on `create_items_from_spec` and
// `request_spec_refinement`, and the refusals change nothing.
//
// What it leaves in hq, which has no delete for a goal or a spec: the goal, the spec (two versions)
// and its refinement request, all named `Acceptance ... <tag>`; the proposal, approved. At the end
// (`endIntent`) the six items are stopped through the founder and the goal is dropped (left active it
// would stay the founders' default Intent view), the proposal is rejected if the run died before
// anyone decided it, and a refinement request still left `requested` is named. The
// journey starts no attempt and makes no sign-in of its own: the founder's session is the one
// `founderClient` keeps.
test("a founder creates a goal and a spec in /app/intent, asks the agent to refine it, approves the agent's proposal in /app/approvals, creates the items and sees them in Triage on /app/work", {
  // The founder's session cookie is put in the browser: no trace, no video, so it is not recorded.
  // Room for the sign-in fallback of openAppAsFounder waiting out a rate limit.
  timeout: 240_000,
  skip: acceptanceSkip,
  trace: "off",
  video: "off",
}, async ({ app, browser, screen }) => {
  claimRun("intent-goal-items")
  assertAppIsHq(app)
  const founder = await founderClient()
  const key = agentClient()
  const planner = fakePlanner(key)
  const repo = workRepo()
  // The run's tag, the same one the repository carries (workRepo() is acceptance/<tag>).
  const tag = repo.slice(repo.indexOf("/") + 1)
  const goalName = `Acceptance goal ${tag}`
  const specTitle = `Acceptance spec ${tag}`
  // The page's own slug of the title: lower-case words joined by hyphens.
  const specSlug = specTitle.toLowerCase().replace(/[^a-z0-9]+/g, "-")
  const stepTexts = [1, 2, 3, 4, 5].map((n) => `Acceptance step ${n} ${tag}`)
  const run: IntentRun = { specSlug, proposalId: null, goalName }

  // The browser's own POSTs to the items path, counted: Create items must send exactly one.
  const posts: string[] = []
  await browser.route("**/v1/specs/*/items", async (route) => {
    if (route.request.method === "POST") posts.push(route.request.url)
    await route.continue()
  })

  let journeyError: { error: unknown } | null = null
  try {
    // A goal, in the browser: a number the founder enters.
    await openAppAsFounder(app, browser, screen, "/intent")
    await expect(screen.getByRole("heading", "Intent")).toBeVisible()
    await screen.getByRole("button", "New goal").tap()
    await screen.getByRole("textbox", "Name").fill(goalName)
    await screen.getByRole("textbox", "Metric label").fill(`Steps done ${tag}`)
    await screen.getByRole("textbox", "Unit").fill("steps")
    await screen.getByRole("textbox", "Baseline").fill("0")
    await screen.getByRole("textbox", "Target").fill("6")
    await screen.getByRole("button", "Create goal").tap()
    const card = screen.getByRole("article", goalName)
    await expect(card).toBeVisible()
    // The page closes the goal form once the write has ended, which can come after the card shows:
    // a tap on New spec before that would have its form closed again.
    await expect(screen.getByRole("textbox", "Metric label")).toBeHidden()

    // A spec on that goal, on the synthetic repository: one outcome, one check, five steps. The fields
    // are found as textboxes: a label query alone is ambiguous once a spec pane is on the page (its
    // "Acceptance checks" list has the same name), which it is on an org that holds earlier specs.
    await card.getByRole("button", "New spec").tap()
    await screen.getByRole("textbox", "Title").fill(specTitle)
    await screen.getByRole("textbox", "Repo").fill(repo)
    await screen.getByRole("textbox", "Outcome").fill(`A founder sees ${tag} done.`)
    await screen
      .getByRole("textbox", "Risk note")
      .fill("An acceptance spec on a repository that does not exist.")
    await screen
      .getByRole("textbox", "Acceptance checks")
      .fill(`The six steps are done ${tag} | manual`)
    await screen
      .getByRole("textbox", "Steps")
      .fill(stepTexts.map((text) => `${text} | builder`).join("\n"))
    await screen.getByRole("button", "Create spec").tap()
    await expect(screen.getByText(/Drafted by you, nothing created yet/)).toBeVisible()
    await expect(browser).toHaveURL(new RegExp(`/app/intent/${specSlug}$`))
    const spec = await specOf(founder, specSlug)
    expect(spec.repo).toBe(repo)
    expect(spec.steps).toHaveLength(5)
    expect(spec.itemsCreated).toBe(0)

    // Ask the agent to refine it: one request, then the page waits.
    await screen.getByRole("button", "Ask the agent to refine").tap()
    await screen.getByLabel("What should the agent change?").fill(`Add a launch step ${tag}.`)
    await screen.getByRole("button", "Send request").tap()
    await expect(screen.getByText(/Waiting for the agent\./)).toBeVisible()
    expect((await specOf(founder, specSlug)).refinement?.status).toBe("requested")

    // The agent's side: the fake answers this spec's request with a proposal (one step appended).
    const answered = await planner.answer({ id: spec.id, slug: specSlug })
    run.proposalId = answered.proposalId

    // The proposal is under Needs you in Approvals, as a spec, in full; the founder approves it.
    await openAppAsFounder(app, browser, screen, "/approvals")
    await expect(screen.getByRole("heading", "Approvals")).toBeVisible()
    const proposal = screen
      .getByRole("region", "Needs you", { exact: false })
      .getByRole("article", specTitle)
    await expect(proposal).toBeVisible()
    await expect(proposal).toContainText("proposal · spec")
    await expect(proposal).toContainText("Address the refinement request")
    await proposal.getByRole("button", "Approve").tap()
    await expect(proposal).toBeHidden()
    const decided = await proposalById(founder, answered.proposalId)
    expect(decided?.status).toBe("approved")
    expect(decided?.decidedBy).toBe(founder.userId)

    // The spec now has the agent's step: version 2, six steps, refined by an agent.
    const refined = await specOf(founder, specSlug)
    expect(refined.version).toBe(2)
    expect(refined.refinedByAgent).toBe(true)
    expect(refined.steps).toHaveLength(6)
    expect(refined.steps.at(-1)?.key).toBe(answered.stepKey)
    expect(refined.steps.at(-1)?.text).toBe("Address the refinement request")
    await openAppAsFounder(app, browser, screen, `/intent/${specSlug}`)
    await expect(
      screen.getByText(/Drafted by you, refined by an agent, nothing created yet/),
    ).toBeVisible()
    await expect(screen.getByText("Address the refinement request")).toBeVisible()

    // Create 6 items: asked twice in place, ONE POST, then the button is disabled.
    await screen.getByRole("button", "Create 6 items").tap()
    await screen.getByRole("button", "Yes, create 6 items").tap()
    await expect(screen.getByRole("button", "All items created")).toBeDisabled()
    await expect(screen.getByText(/6 of 6 items created/)).toBeVisible()
    expect(posts).toHaveLength(1)

    // Six manual items in Triage, one per step, none started: ids come from hq's own link table.
    const created = await specOf(founder, specSlug)
    const linked = created.steps.flatMap((step) => (step.item ? [step.item] : []))
    expect(linked).toHaveLength(6)
    expect(created.itemsCreated).toBe(6)
    for (const item of linked) {
      expect(item.displayId).toMatch(/^[A-Z]+-\d+$/)
      const facts = await workItemOf(founder, item.id)
      expect(facts.state).toBe("triage")
      expect(facts.attemptList).toHaveLength(0)
      // A manual item: the signal hq stores for what Create items makes has the source manual.
      expect(facts.signal?.source).toBe("manual")
    }

    // They are on the Work board, in Triage.
    await openAppAsFounder(app, browser, screen, "/work")
    await expect(screen.getByRole("heading", "Work")).toBeVisible()
    const triage = screen.getByRole("region", "Triage", { exact: false })
    for (const item of linked)
      await expect(triage.getByText(item.displayId, { exact: true })).toBeVisible()

    // Pressing it again (the button is disabled, so the founder's own call): it creates none.
    const again = await founder.post(`/v1/specs/${spec.id}/items`, {})
    expect(again.status).toBe(200)
    expect(again.json.created).toEqual([])
    expect(again.json.existing).toHaveLength(6)
    expect(posts).toHaveLength(1)

    // The agent's key may not create items or ask for a refinement, and the refusals change nothing.
    for (const [what, path, body] of [
      ["create_items_from_spec", `/v1/specs/${spec.id}/items`, {}],
      ["request_spec_refinement", `/v1/specs/${spec.id}/refinements`, { instructions: "No." }],
    ] as const) {
      const forbidden = await key.post(path, body)
      expect(forbidden.status, what).toBe(403)
      expect(errorCode(forbidden), what).toBe("FORBIDDEN")
    }
    const untouched = await specOf(founder, specSlug)
    expect(untouched.itemsCreated).toBe(6)
    expect(untouched.refinement?.id).toBe(refined.refinement?.id)
    expect(untouched.version).toBe(2)
  } catch (error) {
    journeyError = { error }
  }
  await endIntent(founder, run, journeyError)
})
