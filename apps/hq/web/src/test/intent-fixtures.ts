import type { GoalView, SpecDetail } from "../api/schemas"
import { goalFixture, INTENT_IDS, specFixture } from "./fixtures"

// Goal and spec fixtures of the Intent screens that the default world does not hold: a second spec
// on a goal, and text an outsider could have written. Kept apart from fixtures.ts, whose goal and
// spec parts are compared with the seed value for value.

/** Text that would do harm if it were ever read as markup. */
export const HOSTILE = {
  img: "<img src=x onerror=alert(1)>",
  script: "<script>alert(1)</script>",
  link: "[click here](https://evil.example/phish)",
  bold: "**not bold**",
} as const

const stamp = "2026-11-17T08:00:00.000Z"

/** A second spec of the activation goal, newer than the checklist. */
export function secondSpecFixture(): SpecDetail {
  const fields: NonNullable<SpecDetail["fields"]> = {
    outcome: "A workspace that stalls on setup gets one clear next step.",
    outOfScope: [],
    riskTier: 3,
    riskNote: "A banner only.",
    checks: [{ key: "banner", text: "The banner names the next step", method: "e2e" }],
    steps: [
      { key: "copy", text: "Write the banner copy", role: "founder" },
      { key: "build", text: "Build the banner", role: "builder" },
    ],
  }
  return specFixture({
    id: "6b1a6f75-1c1e-4d64-8eae-3b2d1e7f8003",
    slug: "setup-nudge",
    title: "Setup nudge",
    fields,
    steps: fields.steps.map((step) => ({ ...step, item: null })),
    itemsPlanned: 2,
    createdAt: "2026-11-17T09:00:00.000Z",
  })
}

/** The activation goal listing both its specs, the checklist first (hq lists oldest first). */
export function goalWithTwoSpecs(): GoalView {
  return goalFixture({
    specs: [
      { slug: "onboarding-checklist", title: "Onboarding checklist" },
      { slug: "setup-nudge", title: "Setup nudge" },
    ],
  })
}

/** A goal and a spec whose every text field carries markup, a markdown link and a script. */
export function hostileFixtures(): { goal: GoalView; spec: SpecDetail } {
  const name = `${HOSTILE.img} goal`
  const fields: NonNullable<SpecDetail["fields"]> = {
    outcome: `${HOSTILE.script} ${HOSTILE.bold}`,
    outOfScope: [HOSTILE.link],
    riskTier: 1,
    riskNote: HOSTILE.img,
    checks: [{ key: "bad", text: HOSTILE.link, method: "e2e" }],
    steps: [{ key: "bad", text: `${HOSTILE.img} ${HOSTILE.link}`, role: "builder" }],
  }
  const goal = goalFixture({
    id: INTENT_IDS.goalBilling,
    name,
    specs: [{ slug: "hostile", title: HOSTILE.img }],
  })
  const spec = specFixture({
    id: INTENT_IDS.specCheckout,
    slug: "hostile",
    title: HOSTILE.img,
    goal: { id: goal.id, name },
    fields,
    steps: fields.steps.map((step) => ({ ...step, item: null })),
    itemsPlanned: 1,
    createdAt: stamp,
  })
  return { goal, spec }
}
