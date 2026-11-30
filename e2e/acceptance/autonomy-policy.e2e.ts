import { test } from "@e2e-dev/web"
import { expect } from "e2e"

import {
  acceptanceSkip,
  agentClient,
  assertAppIsHq,
  auditOf,
  autonomyOf,
  beginAutonomy,
  CLASS_NAMES,
  canonicalJson,
  claimRun,
  endAutonomy,
  errorCode,
  founderClient,
  openAppAsFounder,
  policyChangesOf,
  runTag,
} from "./support"

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// Phase 5 acceptance on a deployed org: the autonomy policy on /app/runner. A founder narrows the
// attempts per day and sets one signal class to Open PR in the browser, saves with a note, and the
// change log names the founder's account, the time and each setting before and after (read from hq
// and from the screen). Then what the founders have not decided is refused: in the API, four
// violating policies (a level above the ceiling, the auto-merge flag, a root setting that is not a
// policy setting, a Tier 1 gate that is not one) each answer 400 `Policy refused` and leave a
// `policy_refused` audit row of their own, naming that one path and rule, and no new version; in
// the browser, a Tier 2 path that Tier 1 owns shows the violation and Save stays disabled. The
// agent's key gets 403 on the save.
//
// It restores the policy it found, but only its own change (`endAutonomy`): it saves the one found
// with the version its own save got as `baseVersion`, so a co-founder's save in the meantime is
// never written over (hq answers CONFLICT, or the stored version is not the run's: it is left in
// place and reported, and the run fails). Agents are never paused here. It starts no attempt, makes
// no sign-in of its own (the founder's session is the one `founderClient` keeps) and touches no
// work item or readiness data. The narrower day is restored at the end of the journey: for those
// seconds the day's attempt count is one lower than the policy had it.
//
// The Save button stays disabled until hq has answered the validation of the latest edit, so the
// journey waits for it to be enabled.
test("a founder narrows attempts per day and sets a class to Open PR on /app/runner, the change log shows who, when and before and after, and a violating change is refused", {
  // The founder's session cookie is put in the browser: no trace, no video, so it is not recorded.
  // Room for the sign-in fallback of openAppAsFounder waiting out a rate limit.
  timeout: 240_000,
  skip: acceptanceSkip,
  trace: "off",
  video: "off",
}, async ({ app, browser, screen }) => {
  claimRun("autonomy-policy")
  assertAppIsHq(app)
  const founder = await founderClient()
  const agent = agentClient()
  const tag = runTag()
  const note = `acceptance ${tag}`

  let run: Awaited<ReturnType<typeof beginAutonomy>> | null = null
  let journeyError: { error: unknown } | null = null
  try {
    run = await beginAutonomy(founder, tag)
    const { found } = run

    // What this run changes: one fewer attempt a day, and the first class that is not at Open PR yet.
    const narrower = found.policy.attempts.perDay - 1
    if (narrower < 1) throw new Error("attempts per day is 1 already: there is nothing to narrow")
    const cls = Object.keys(CLASS_NAMES).find((name) => found.policy.autonomy[name] !== "open_pr")
    if (cls === undefined) throw new Error("every class is at Open PR already: nothing to set")
    const was = found.policy.autonomy[cls]
    const className = CLASS_NAMES[cls] as string

    // The browser: edit two settings, wait for hq's check of the edit, save with a note.
    await openAppAsFounder(app, browser, screen, "/runner")
    await expect(screen.getByRole("heading", "Runner and policy")).toBeVisible()
    await screen.getByLabel("Attempts per day").fill(String(narrower))
    await screen.getByRole("group", `Level for ${className}`).getByRole("button", "Open PR").tap()
    const save = screen.getByRole("button", "Save changes")
    await expect(save).toBeEnabled()
    await screen.getByLabel("Note for the change log (optional)").fill(note)
    // From the tap on, the run may have saved: the ending finds the save by its note if it must.
    run.policy = { note, version: null }
    await save.tap()
    const savedNotice = screen.getByText(/^Saved as version \d+\.$/)
    await expect(savedNotice).toBeVisible()
    const version = Number(/(\d+)/.exec((await savedNotice.textContent()) ?? "")?.[1])
    run.policy.version = version
    // The very next version after the one found: a co-founder's save between the start and this
    // one would make it later, and the ending then leaves the policy in place.
    expect(version).toBe(found.version + 1)

    // hq holds exactly that: the new version, the founder's account, and nothing else changed.
    const saved = await autonomyOf(founder)
    expect(saved.version).toBe(version)
    expect(saved.updatedBy).toBe(founder.userId)
    expect(saved.policy.attempts.perDay).toBe(narrower)
    expect(saved.policy.autonomy[cls]).toBe("open_pr")
    expect(
      canonicalJson({
        ...saved.policy,
        attempts: { ...saved.policy.attempts, perDay: found.policy.attempts.perDay },
        autonomy: { ...saved.policy.autonomy, [cls]: was },
      }),
    ).toBe(canonicalJson(found.policy))

    // The change log (hq): who, when, the note, and each setting before and after.
    const entry = (await policyChangesOf(founder)).find((change) => change.version === version)
    expect(entry).toMatchObject({ version, by: founder.userId, note })
    expect(entry?.changes).toEqual(
      expect.arrayContaining([
        { path: "attempts.perDay", before: found.policy.attempts.perDay, after: narrower },
        { path: `autonomy.${cls}`, before: was, after: "open_pr" },
      ]),
    )
    expect(Math.abs(Date.parse(entry?.at ?? "") - Date.now())).toBeLessThan(10 * 60_000)
    const savedAudit = (await auditOf(founder, "policy_saved")).filter(
      (row) => row.actorId === founder.userId && row.message === note,
    )
    expect(savedAudit).toHaveLength(1)
    expect(savedAudit[0]).toMatchObject({ actorType: "founder", kind: "policy_saved" })
    expect(savedAudit[0]?.detail?.paths).toEqual(
      expect.arrayContaining(["attempts.perDay", `autonomy.${cls}`]),
    )

    // The change log (screen): the same version, the founder's account, the note and the changes.
    // The row's text runs the version and the account together (they are two spans), and an account
    // id may start with a digit: the row is the one whose text starts with both, in that order.
    const logged = screen
      .getByRole("listitem")
      .filter({ hasText: new RegExp(`^Version ${version}\\s*${escape(founder.userId)}`) })
    await expect(logged).toContainText(founder.userId)
    await expect(logged).toContainText(note)
    await expect(logged).toContainText(
      `attempts.perDay: ${found.policy.attempts.perDay} -> ${narrower}`,
    )
    await expect(logged).toContainText(`autonomy.${cls}: ${was} -> open_pr`)

    // The browser's violating change: payments/** is Tier 1's, so it cannot be a Tier 2 path.
    // hq says so, the screen shows it, and Save stays disabled (it is disabled while hq checks too,
    // so the journey waits for the problem to be named first).
    const tier2Paths = screen.getByLabel("Core journey paths (one per line)")
    await tier2Paths.fill([...saved.policy.tiers.tier2.paths, "payments/**"].join("\n"))
    await expect(screen.getByText("1 problem to fix before saving")).toBeVisible()
    await expect(screen.getByText(/tiers\.tier2\.paths/)).toBeVisible()
    await expect(screen.getByRole("button", "Save changes")).toBeDisabled()
    await screen.getByRole("button", "Discard").tap()
    await expect(screen.getByRole("button", "Save changes")).toHaveCount(0)
    expect((await autonomyOf(founder)).version).toBe(version)

    // The API's violating changes: each is refused in full (400 `Policy refused`), writes no
    // version and leaves a policy_refused row of its own for the founder, naming the one path and
    // rule that POST broke (each violating policy breaks exactly one thing, so a row is tied to it).
    const seqBefore = Math.max(0, ...(await auditOf(founder, "policy_refused")).map((r) => r.seq))
    const clone = () => structuredClone(saved.policy)
    const aboveCeiling = clone()
    aboveCeiling.autonomy.sentry = "auto_merge"
    const autoMergeFlag = clone()
    autoMergeFlag.flags.autoMergeByPolicy = true
    const moneyKey = { ...clone(), dailyCapUsd: 5 }
    const tierGate = clone()
    ;(tierGate.tiers.tier1 as Record<string, unknown>).gate = "none"
    const refusedAs: [string, unknown, string, string][] = [
      ["a level above the ceiling", aboveCeiling, "autonomy.sentry", "level_above_founder_ceiling"],
      ["the auto-merge flag", autoMergeFlag, "flags.autoMergeByPolicy", "flag_without_decision"],
      ["a root money key", moneyKey, "dailyCapUsd", "unknown_key"],
      ["a Tier 1 gate", tierGate, "tiers.tier1.gate", "unknown_key"],
    ]
    for (const [what, policy] of refusedAs) {
      const refused = await founder.post("/v1/autonomy/policy", {
        baseVersion: version,
        policy,
        note: `${note}: ${what}`,
      })
      expect(refused.status, what).toBe(400)
      expect(errorCode(refused), what).toBe("BAD_REQUEST")
      expect((refused.json.error as { message?: string }).message, what).toMatch(/^Policy refused/)
    }
    expect((await autonomyOf(founder)).version).toBe(version)
    const refusals = (await auditOf(founder, "policy_refused")).filter((row) => row.seq > seqBefore)
    expect(refusals.length).toBeGreaterThanOrEqual(refusedAs.length)
    for (const row of refusals) {
      expect(row).toMatchObject({ actorType: "founder", actorId: founder.userId })
    }
    const violationsOf = (row: (typeof refusals)[number]) =>
      ((row.detail?.violations ?? []) as { path: string; rule: string }[]).map(
        (violation) => `${violation.path}: ${violation.rule}`,
      )
    for (const [what, , path, rule] of refusedAs) {
      expect(
        refusals.filter((row) => violationsOf(row).join() === `${path}: ${rule}`),
        `a policy_refused row for ${what}: ${path}, ${rule}`,
      ).toHaveLength(1)
    }

    // The agent's key may read the policy and can never save one.
    expect((await agent.get("/v1/autonomy/policy")).status).toBe(200)
    const forbidden = await agent.post("/v1/autonomy/policy", {
      baseVersion: version,
      policy: saved.policy,
    })
    expect(forbidden.status).toBe(403)
    expect(errorCode(forbidden)).toBe("FORBIDDEN")
    expect((await autonomyOf(founder)).version).toBe(version)
  } catch (error) {
    journeyError = { error }
  }
  if (run === null) throw (journeyError as { error: unknown }).error
  await endAutonomy(founder, run, [], journeyError)
})
