// Seeds the Intent and Designs screens' state into a running hq so every screenshot of them starts
// from the same place: the mock's three goals (activation 38 to 50, now 41; checkout 93.5 to 96, now
// 94.2; billing 14 to 5, now 12), its two specs on the first two goals, and TWO designs.
//
// `onboarding-checklist` has the extension svg (a named departure from the mock's .html: pins work on
// svg only), versions v1 to v3, the mock's five comments (pinned at its anchors snapped to the 5
// percent grid; four resolved in v3, the third waiting for the founder) and the recorded open pull
// request on v3. `onboarding-notes` has the extension html, one version with its
// file and a second with `content: null`, so the screen shows an svg image with pins, an html file
// as text, and a version with no file to show.
//
// It writes only through hq's public `/v1` operations, as a signed-in founder: it takes a cookie
// file (the `Cookie` header value of a founder's session, or a curl/Netscape cookie jar), signs
// nothing in and touches no database. The agent's own operations it calls (record_design_version,
// reply_design_comment, record_design_pull_request) record an AGENT whoever calls them, so a
// founder session may use them, as the seed of Phase 4 does; every write sends the trusted Origin of
// the base url, as the app does. It never accepts a version, never makes items from a spec, never
// asks for a refinement and never resolves a comment: those are the founder's to do on screen.
//
// A comment, a goal value and a design can never be deleted, so a wrong base url would leave rows in
// a real organization: the script refuses a base url that is not this machine (localhost, a
// *.localhost name, 127.0.0.0/8 or ::1) unless `--allow-remote` is passed.
//
// Idempotent: a goal is found again by its name, a spec by its slug and a design by its slug; with
// all seven present nothing is written. The unit is the part, not the run: a first run that died
// half-way through a design leaves it partly built, and a second run counts it as found and does
// not repair it (seed a fresh database instead).
//
// Usage: node scripts/seed-intent.mjs <baseUrl> <cookieFile> [--allow-remote]
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

import { cookieHeaderFrom, isLoopback } from "./seed-work.mjs"

export { cookieHeaderFrom, isLoopback }

const REPO = "acme/web"
/** The number of the pull request recorded on the checklist's v3. */
export const PULL_REQUEST_NUMBER = 214
const BRANCH_PREFIX = "agent/"

/** The mock's three goals; a founder enters the numbers. */
export const GOALS = [
  {
    key: "activation",
    name: "Onboarding activation",
    metric: {
      source: "founder",
      label: "Activation within 7 days",
      unit: "%",
      baseline: 38,
      target: 50,
    },
    currentValue: 41,
  },
  {
    key: "checkout",
    name: "Fewer checkout drop-offs",
    metric: {
      source: "founder",
      label: "Checkout completion",
      unit: "%",
      baseline: 93.5,
      target: 96,
    },
    currentValue: 94.2,
  },
  {
    key: "billing",
    name: "Self-serve billing",
    metric: {
      source: "founder",
      label: "Billing tickets per week",
      unit: "tickets",
      baseline: 14,
      target: 5,
    },
    currentValue: 12,
  },
]

/**
 * The mock's two specs. The risk note is the fixture note, not the mock's sample ("Auto-merge behind
 * a flag once the e2e checks pass"): auto-merge is not built. The PostHog step reads "Add an
 * activation event" (PostHog is not connected).
 */
export const SPECS = [
  {
    goal: "activation",
    slug: "onboarding-checklist",
    title: "Onboarding checklist",
    fields: {
      outcome:
        "A new workspace sees a short checklist on first load and finishes setup without help.",
      outOfScope: ["Email nudges", "Admin-configurable steps"],
      riskTier: 2,
      riskNote: "Core journey. Merge stays a founder approval.",
      checks: [
        {
          key: "first-load",
          text: "A new workspace sees the checklist on first load",
          method: "e2e",
        },
        {
          key: "live-progress",
          text: "Completing a step updates the progress bar without a reload",
          method: "e2e",
        },
        {
          key: "dismiss",
          text: "The checklist can be dismissed and does not come back",
          method: "e2e",
        },
        {
          key: "activation",
          text: "Activation within 7 days reaches 50%",
          method: "metric",
          detail: "14 days",
        },
      ],
      steps: [
        { key: "design", text: "Finish the checklist design (v4)", role: "design agent" },
        {
          key: "build",
          text: "Build the checklist component",
          role: "builder",
          detail: "about 2 attempts",
        },
        { key: "e2e", text: "Add e2e tests for the three acceptance checks", role: "builder" },
        { key: "event", text: "Add an activation event", role: "builder" },
        { key: "verify", text: "Check activation after 14 days", role: "verifier" },
      ],
    },
  },
  {
    goal: "checkout",
    slug: "checkout-summary",
    title: "Checkout summary",
    fields: {
      outcome: "The order summary shows the total, tax and delivery before the customer pays.",
      outOfScope: [],
      riskTier: 1,
      riskNote: "Touches what a customer is charged. Every change is a founder approval.",
      checks: [
        { key: "totals", text: "The summary total equals the amount charged", method: "e2e" },
        {
          key: "completion",
          text: "Checkout completion reaches 96%",
          method: "metric",
          detail: "14 days",
        },
      ],
      steps: [
        { key: "build", text: "Build the order summary", role: "builder" },
        { key: "e2e", text: "Add e2e tests for the totals", role: "builder" },
        { key: "verify", text: "Check completion after 14 days", role: "verifier" },
      ],
    },
  },
]

const branchOf = (slug, n) => `${BRANCH_PREFIX}design-${slug}-v${n}`
/** A head sha: 40 hex characters, `seed` repeated. */
const sha = (seed) => seed.repeat(20)

/**
 * The checklist as svg, drawn as the mock's "Finish setup" card. v1 and v2 carry what the founder's
 * five comments ask about (a long title, a count without a bar, rows that look alike, a button that
 * names nothing, low contrast boxes); v3 is the answer. Static markup: no script, no handler.
 */
export const checklistSvg = (n) => {
  const done = n === 3
  const rows = [
    ["Connect your repository", 1],
    ["Add your Sentry project", 1],
    ["Invite a teammate", 0],
    ["Set autonomy level", 0],
    ["Run your first fix", 0],
  ]
  const rowSvg = rows
    .map(([label, ticked], i) => {
      const y = 110 + i * 52
      const strong = done && i >= 3
      const fill = ticked ? "gainsboro" : "white"
      const edge = strong ? "royalblue" : ticked ? "gainsboro" : "lightgray"
      const box = ticked ? "royalblue" : done ? "slategray" : "silver"
      return (
        `<rect x="24" y="${y}" width="352" height="44" rx="10" fill="${fill}" stroke="${edge}"/>` +
        `<rect x="40" y="${y + 13}" width="18" height="18" rx="5" fill="${ticked ? "royalblue" : "none"}" stroke="${box}" stroke-width="2"/>` +
        `<text x="70" y="${y + 27}" font-family="sans-serif" font-size="14" font-weight="${strong ? 600 : 400}" fill="${ticked ? "dimgray" : "darkslategray"}">${label}</text>`
      )
    })
    .join("\n")
  const progress = done
    ? `<rect x="24" y="72" width="296" height="4" rx="2" fill="lightgray"/>\n` +
      `<rect x="24" y="72" width="118" height="4" rx="2" fill="royalblue"/>\n` +
      `<text x="332" y="78" font-family="sans-serif" font-size="12" fill="dimgray">2 of 5</text>`
    : `<text x="24" y="82" font-family="sans-serif" font-size="12" fill="dimgray">2 of 5 steps done</text>`
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 440" role="img">`,
    `<title>Onboarding checklist</title>`,
    `<desc>Version ${n}</desc>`,
    `<rect width="400" height="440" rx="14" fill="whitesmoke"/>`,
    `<text x="24" y="50" font-family="sans-serif" font-size="20" font-weight="600" fill="darkslategray">${done ? "Finish setup" : "Finish setting up your workspace today"}</text>`,
    progress,
    rowSvg,
    `<rect x="24" y="380" width="352" height="44" rx="10" fill="royalblue"/>`,
    `<text x="200" y="407" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="600" fill="white">${done ? "Invite a teammate" : "Continue"}</text>`,
    `</svg>`,
  ].join("\n")
}

export const NOTES_HTML =
  "<html><body><h1>Onboarding notes</h1><p>First pass at the first-run copy.</p></body></html>"

/** The two designs. The extension belongs to the design, not to a version. */
export const DESIGNS = [
  {
    slug: "onboarding-checklist",
    name: "Onboarding checklist",
    extension: "svg",
    brief: "A short checklist for a new workspace's first run: five steps and a progress bar.",
    specSlug: "onboarding-checklist",
  },
  {
    slug: "onboarding-notes",
    name: "Onboarding notes",
    extension: "html",
    brief: "The first-run copy, as notes.",
  },
]

/**
 * Seed the goals, specs and designs. `fetch` defaults to the global one; a test passes one that calls
 * the app. Returns what it built and what it found, as `goal:<key>`, `spec:<slug>` and
 * `design:<slug>`, and any warnings.
 */
export async function seedIntent({
  baseUrl,
  cookie,
  fetch = globalThis.fetch,
  allowRemote = false,
}) {
  const base = new URL(baseUrl)
  if (!allowRemote && !isLoopback(baseUrl)) {
    throw new Error(
      `${base.origin} is not this machine. Comments and goal values can never be deleted, so ` +
        "seeding a real organization would leave rows in it for good. Pass --allow-remote if you mean it.",
    )
  }
  const origin = base.origin
  const prefix = base.pathname.replace(/\/$/, "")
  const touched = []
  const built = []
  const found = []
  const warnings = []

  async function call(method, path, body, okStatuses = []) {
    touched.push(`${method} ${path}`)
    const headers = { cookie, origin }
    if (method !== "GET") headers["content-type"] = "application/json"
    const init = { method, headers }
    if (method !== "GET") init.body = JSON.stringify(body ?? {})
    const res = await fetch(`${origin}${prefix}${path}`, init)
    const text = await res.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {
      json = undefined
    }
    if (!res.ok && !okStatuses.includes(res.status)) {
      const message = json?.error?.message ?? text.slice(0, 200)
      throw new Error(`${method} ${path} answered ${res.status}: ${message}`)
    }
    return { status: res.status, json }
  }
  const api = async (method, path, body) => (await call(method, path, body)).json
  const post = (path, body) => api("POST", path, body)

  const existingGoals = (await api("GET", "/v1/goals")).goals
  const goalIds = new Map()
  for (const goal of GOALS) {
    const label = `goal:${goal.key}`
    const there = existingGoals.find((g) => g.name === goal.name)
    if (there) {
      goalIds.set(goal.key, there.id)
      found.push(label)
      continue
    }
    const made = await post("/v1/goals", {
      name: goal.name,
      metric: goal.metric,
      state: "active",
      currentValue: goal.currentValue,
    })
    goalIds.set(goal.key, made.goalId)
    built.push(label)
  }

  for (const spec of SPECS) {
    const label = `spec:${spec.slug}`
    const there = await call("GET", `/v1/specs/${encodeURIComponent(spec.slug)}`, undefined, [404])
    if (there.status === 200) {
      found.push(label)
      continue
    }
    const goalId = goalIds.get(spec.goal)
    if (!goalId) throw new Error(`the goal ${spec.goal} is not there`)
    await post("/v1/specs", {
      goalId,
      slug: spec.slug,
      title: spec.title,
      repo: REPO,
      fields: spec.fields,
    })
    built.push(label)
  }

  const existingDesigns = (await api("GET", "/v1/designs")).designs
  const bySlug = (slug) => existingDesigns.find((d) => d.slug === slug)

  /** Record a version the agent drafted, and the pull request it opened for it. */
  async function record(designId, slug, n, summary, content, headSeed) {
    await post(`/v1/designs/${designId}/versions`, {
      branch: branchOf(slug, n),
      headSha: sha(headSeed),
      summary,
      content,
    })
  }
  /** A founder's pin on a version. */
  const pin = (designId, versionNumber, x, y, body) =>
    post(`/v1/designs/${designId}/comments`, { body, anchor: { x, y }, versionNumber })
  /** The agent answers a comment: resolved in a version, or a question for the founder. */
  const answer = (commentId, body, extra) =>
    post(`/v1/design-comments/${commentId}/replies`, { body, ...extra })

  const [checklist, notes] = DESIGNS
  if (bySlug(checklist.slug)) {
    found.push(`design:${checklist.slug}`)
  } else {
    const { designId } = await post("/v1/designs", {
      name: checklist.name,
      slug: checklist.slug,
      extension: checklist.extension,
      repo: REPO,
      brief: checklist.brief,
      specSlug: checklist.specSlug,
    })
    await record(
      designId,
      checklist.slug,
      1,
      "First draft: the five steps and a count.",
      checklistSvg(1),
      "a1",
    )
    await record(
      designId,
      checklist.slug,
      2,
      "Labels and spacing tightened.",
      checklistSvg(2),
      "b2",
    )
    // The founder reviews v2 and pins five comments, on the mock's anchors (the 5 percent grid).
    // Every pin comes before v3: a comment after the newest version reads "agent drafting v4".
    const c1 = await pin(
      designId,
      2,
      90,
      10,
      "The title is too long. Can it fit on one line at this width?",
    )
    const c2 = await pin(designId, 2, 95, 20, "Progress should be a bar, not only text.")
    const c3 = await pin(
      designId,
      2,
      95,
      70,
      'Why do "Set autonomy level" and "Run your first fix" look like every other row?',
    )
    const c4 = await pin(designId, 2, 5, 95, "The button should say what happens next.")
    const c5 = await pin(designId, 2, 5, 45, "Checkbox contrast is too low.")
    await record(
      designId,
      checklist.slug,
      3,
      "Shorter title, a progress bar, stronger rows and a named button.",
      checklistSvg(3),
      "c3",
    )
    await answer(c1.commentId, 'Shortened to "Finish setup". Fixed in v3.', {
      inVersion: 3,
      resolves: true,
    })
    await answer(c2.commentId, "Added a 4 px bar and kept the count beside it. Fixed in v3.", {
      inVersion: 3,
      resolves: true,
    })
    await answer(
      c3.commentId,
      'They matter most, so v3 gives them a stronger border and weight. Should they also move above "Invite a teammate"?',
      { inVersion: 3, asksFounder: true },
    )
    await answer(c4.commentId, 'It now names the next step, "Invite a teammate". Fixed in v3.', {
      inVersion: 3,
      resolves: true,
    })
    await answer(
      c5.commentId,
      "Raised the checkbox border to 4.5:1 against the row. Fixed in v3.",
      { inVersion: 3, resolves: true },
    )
    await post("/v1/design-pull-requests", {
      branch: branchOf(checklist.slug, 3),
      number: PULL_REQUEST_NUMBER,
      state: "open",
      headSha: sha("c3"),
    })
    built.push(`design:${checklist.slug}`)
  }

  if (bySlug(notes.slug)) {
    found.push(`design:${notes.slug}`)
  } else {
    const { designId } = await post("/v1/designs", {
      name: notes.name,
      slug: notes.slug,
      extension: notes.extension,
      repo: REPO,
      brief: notes.brief,
    })
    await record(designId, notes.slug, 1, "First pass at the copy.", NOTES_HTML, "d4")
    // The second file is too big to store: the agent records the version with no snapshot.
    await record(
      designId,
      notes.slug,
      2,
      "A second pass; the file is too big to store.",
      null,
      "e5",
    )
    built.push(`design:${notes.slug}`)
  }

  return { built, found, warnings, touched }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const allowRemote = args.includes("--allow-remote")
  const [baseUrl, cookieFile] = args.filter((arg) => arg !== "--allow-remote")
  if (!baseUrl || !cookieFile) {
    process.stderr.write(
      "usage: node scripts/seed-intent.mjs <baseUrl> <cookieFile> [--allow-remote]\n",
    )
    process.exit(2)
  }
  const cookie = cookieHeaderFrom(readFileSync(cookieFile, "utf8"))
  const result = await seedIntent({ baseUrl, cookie, allowRemote })
  for (const warning of result.warnings) process.stderr.write(`warning: ${warning}\n`)
  const { touched: _touched, ...summary } = result
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
}
