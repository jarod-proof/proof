// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { act, fireEvent, waitFor, within } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { createQueryClient } from "../api/query-client"
import { hqKeys } from "../api/query-keys"
import type { AutonomyPolicyView } from "../api/schemas"
import { DEFAULT_POLICY } from "../../../src/policy/defaults"
import { createFakeHq, type FakeHq } from "../test/fake-hq"
import { autonomyPolicyFixture } from "../test/fixtures"
import { renderApp } from "../test/render"
import { VALIDATE_DELAY_MS } from "./runner"

type App = Awaited<ReturnType<typeof renderApp>>

const POLICY = "/v1/autonomy/policy"
const VALIDATE = "/v1/autonomy/policy/validation"
const PAUSE = "/v1/autonomy/pause"
const RESUME = "/v1/autonomy/resume"
const saves = (hq: FakeHq) => hq.sent.filter((s) => s.path === POLICY && s.method === "POST")
const validations = (hq: FakeHq) => hq.sent.filter((s) => s.path === VALIDATE)
const gets = (hq: FakeHq) => hq.sent.filter((s) => s.path === POLICY && s.method === "GET")
const posts = (hq: FakeHq) => hq.sent.filter((s) => s.method === "POST")

const pathOf = (input: RequestInfo | URL) =>
  new URL(
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    "http://localhost:3100",
  ).pathname

/** Wrap hq.fetch (before the app renders): `hook` may answer a request itself or let it through. */
function intercept(
  hq: FakeHq,
  hook: (path: string, init: RequestInit | undefined) => Promise<Response | undefined> | undefined,
) {
  const real = hq.fetch
  hq.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const answered = await hook(pathOf(input), init)
    return answered ?? real(input, init)
  }) as typeof fetch
}

function deferred() {
  let release: () => void = () => {}
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

async function runner(hq: FakeHq = createFakeHq()): Promise<App> {
  const app = await renderApp({ path: "/app/runner", hq })
  await app.findByRole("heading", { name: "Autonomy by signal class" })
  return app
}

const region = (app: App, name: string) => within(app.getByRole("region", { name }))
const levelButton = (app: App, cls: string, name: string) =>
  within(app.getByRole("group", { name: `Level for ${cls}` })).getByRole("button", { name })

/** Save changes, once hq has looked at the edit (Save is disabled while it is checking). */
async function saveReady(app: App): Promise<HTMLButtonElement> {
  const button = (await app.findByRole("button", { name: "Save changes" })) as HTMLButtonElement
  await waitFor(() => expect(button.disabled).toBe(false), { timeout: 4000 })
  return button
}

type PolicyConfigShape = ReturnType<typeof autonomyPolicyFixture>["policy"]
/** The policy a recorded request carried (the request must exist: a test that expects one fails first). */
const policyOf = (sent: FakeHq["sent"][number] | undefined): PolicyConfigShape => {
  if (!sent) throw new Error("no request was sent")
  return (sent.body as { policy: PolicyConfigShape }).policy
}

const baseVersionOf = (sent: FakeHq["sent"][number] | undefined): number => {
  if (!sent) throw new Error("no request was sent")
  return (sent.body as { baseVersion: number }).baseVersion
}

/** Let every promise already settled run its continuations (no timer: a flush of the microtask queue). */
const flush = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve()
  })
/** Wait past the quiet moment before hq is asked about an edit: tied to the constant, not to a guess. */
const pastQuietMoment = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, VALIDATE_DELAY_MS + 100)))

const cachedPolicy = (app: App) =>
  app.queryClient.getQueryData<AutonomyPolicyView>(hqKeys.autonomyPolicy())

const editSentry = async (app: App) => {
  await app.user.click(levelButton(app, "Sentry error", "Open PR"))
}

describe("the policy editor: levels, Save, Discard", () => {
  it("with the undecided ceiling Auto-merge is disabled everywhere and Open PR is selectable", async () => {
    const app = await runner()
    const merges = app.getAllByRole("button", { name: "Auto-merge" }) as HTMLButtonElement[]
    expect(merges).toHaveLength(6)
    expect(merges.every((b) => b.disabled)).toBe(true)
    const opens = app.getAllByRole("button", { name: "Open PR" }) as HTMLButtonElement[]
    expect(opens.every((b) => !b.disabled)).toBe(true)
  })

  it("selecting Open PR for Sentry makes the page dirty; Save sends exactly one POST with baseVersion and the whole policy", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    expect(app.queryByRole("button", { name: "Save changes" })).toBeNull()
    await editSentry(app)
    expect(levelButton(app, "Sentry error", "Open PR").getAttribute("aria-pressed")).toBe("true")
    const save = await saveReady(app)
    await app.user.click(save)
    await app.findByText("Saved as version 1.")
    expect(saves(hq)).toHaveLength(1)
    const sent = saves(hq)[0]
    expect(sent?.credentials).toBe("same-origin")
    expect(Object.keys(sent?.body as object).sort()).toEqual(["baseVersion", "policy"])
    const body = sent?.body as {
      baseVersion: number
      policy: ReturnType<typeof autonomyPolicyFixture>["policy"]
    }
    expect(body.baseVersion).toBe(0)
    const expected = structuredClone(autonomyPolicyFixture().policy)
    expected.autonomy.sentry = "open_pr"
    expect(body.policy).toEqual(expected)
    // the pinned fields travel exactly as loaded
    expect(body.policy.flags).toEqual(autonomyPolicyFixture().policy.flags)
    expect(body.policy.autoMerge).toEqual(autonomyPolicyFixture().policy.autoMerge)
    expect(hq.state.autonomy.version).toBe(1)
  })

  it("a note goes with the save, and a save without one sends no note key", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    await editSentry(app)
    await app.user.type(app.getByLabelText("Note for the change log (optional)"), "  try it  ")
    await app.user.click(await saveReady(app))
    await app.findByText("Saved as version 1.")
    expect(saves(hq)[0]?.body).toMatchObject({ baseVersion: 0, note: "try it" })
  })

  it("after Save the cache shows the new policy at once (optimistic) and the change log gains a row after the refetch", async () => {
    const hq = createFakeHq()
    const hold = deferred()
    intercept(hq, (path, init) =>
      path === POLICY && init?.method === "POST" ? hold.promise.then(() => undefined) : undefined,
    )
    const app = await runner(hq)
    await editSentry(app)
    await app.user.click(await saveReady(app))
    // the POST is still on its way: the cache already says Open PR, and the bar says Saving
    await waitFor(() => expect(cachedPolicy(app)?.policy.autonomy.sentry).toBe("open_pr"))
    expect(app.getByRole("button", { name: "Saving" })).toBeTruthy()
    expect(region(app, "Change log").queryByText(/Version 1/)).toBeNull()
    hold.release()
    await app.findByText("Saved as version 1.")
    await waitFor(() => expect(region(app, "Change log").getByText(/Version 1/)).toBeTruthy())
    expect(region(app, "Change log").getByText(/autonomy\.sentry: observe -> open_pr/)).toBeTruthy()
    // saved: nothing is dirty any more
    expect(app.queryByRole("button", { name: "Save changes" })).toBeNull()
    expect(cachedPolicy(app)?.version).toBe(1)
  })

  it("a server refusal restores the previous value in the cache, shows the message in role alert and sends no second request", async () => {
    const hq = createFakeHq()
    const hold = deferred()
    let attempts = 0
    intercept(hq, (path, init) =>
      path === POLICY && init?.method === "POST"
        ? hold.promise.then(() => {
            attempts += 1
            return Response.json(
              {
                error: {
                  code: "BAD_REQUEST",
                  message:
                    "Policy refused: autonomy.sentry: a level above what the founders decided",
                  hint: "autonomy.sentry: a level above what the founders decided",
                },
              },
              { status: 400 },
            )
          })
        : undefined,
    )
    const app = await runner(hq)
    await editSentry(app)
    await app.user.click(await saveReady(app))
    await waitFor(() => expect(cachedPolicy(app)?.policy.autonomy.sentry).toBe("open_pr"))
    hold.release()
    const alert = await app.findByRole("alert")
    expect(alert.textContent).toBe(
      "Policy refused: autonomy.sentry: a level above what the founders decided",
    )
    // rolled back: the cache is what it was, not what was tried
    expect(cachedPolicy(app)?.policy.autonomy.sentry).toBe("observe")
    expect(cachedPolicy(app)?.version).toBe(0)
    expect(attempts).toBe(1)
    // the draft is still there to fix, and hq's refusal is shown beside the field it names
    expect(levelButton(app, "Sentry error", "Open PR").getAttribute("aria-pressed")).toBe("true")
    expect(
      region(app, "Autonomy by signal class").getByText(
        "autonomy.sentry: a level above what the founders decided",
      ),
    ).toBeTruthy()
    // Discard goes back to what is saved, with no request
    // The cause of the late extra request under load is UNVERIFIED (a refused 400 Save does not
    // re-read). Letting any read in flight finish before counting is a guard, not a confirmed fix.
    await waitFor(() => expect(app.queryClient.isFetching()).toBe(0))
    const before = hq.sent.length
    await app.user.click(app.getByRole("button", { name: "Discard" }))
    expect(levelButton(app, "Sentry error", "Observe").getAttribute("aria-pressed")).toBe("true")
    expect(hq.sent.length).toBe(before)
    expect(app.queryByRole("alert")).toBeNull()
    expect(attempts).toBe(1)
  })

  it("a refusal's markup is text: <b> in the message is never HTML", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    await editSentry(app)
    const save = await saveReady(app)
    hq.state.nextError = {
      status: 400,
      body: {
        error: {
          code: "BAD_REQUEST",
          message: "Policy refused: tiers.tier1.checks: <b>x</b> [l](http://x)",
          hint: "tiers.tier1.checks: <b>x</b> [l](http://x)",
        },
      },
    }
    await app.user.click(save)
    const alert = await app.findByRole("alert")
    expect(alert.textContent).toContain("<b>x</b> [l](http://x)")
    expect(app.container.querySelector("main b, main a[href='http://x']")).toBeNull()
  })

  it("a stale baseVersion 409 says it changed since you looked, reloads, rolls back and offers Reload (Save stays off)", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    await editSentry(app)
    const save = await saveReady(app)
    // another founder saved while this page was open
    hq.state.autonomy.version = 5
    const getsBefore = gets(hq).length
    await app.user.click(save)
    const alert = await app.findByRole("alert")
    expect(alert.textContent).toMatch(/changed since you looked/)
    expect(saves(hq)).toHaveLength(1)
    expect(cachedPolicy(app)?.policy.autonomy.sentry).toBe("observe")
    // it reloaded by itself: the policy was read again and now says version 5
    await waitFor(() => expect(gets(hq).length).toBeGreaterThan(getsBefore))
    await waitFor(() => expect(cachedPolicy(app)?.version).toBe(5))
    // the draft still carries the base it started from, so Save cannot overwrite the other change
    expect((app.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    const again = gets(hq).length
    await app.user.click(app.getByRole("button", { name: "Reload" }))
    await waitFor(() => expect(gets(hq).length).toBeGreaterThan(again))
    await waitFor(() => expect(app.queryByRole("button", { name: "Save changes" })).toBeNull())
    expect(levelButton(app, "Sentry error", "Observe").getAttribute("aria-pressed")).toBe("true")
    expect(app.queryByRole("alert")).toBeNull()
    expect(saves(hq)).toHaveLength(1)
  })

  it("a draft keeps the version it began on: after another founder saved and the page read it again, Save is still refused", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    await editSentry(app)
    const save = await saveReady(app)
    // another founder saved version 5, and this page read the policy again (a pause elsewhere does that)
    hq.state.autonomy.version = 5
    await app.queryClient.invalidateQueries({ queryKey: hqKeys.autonomy() })
    await waitFor(() => expect(cachedPolicy(app)?.version).toBe(5))
    await app.user.click(save)
    const alert = await app.findByRole("alert")
    expect(alert.textContent).toMatch(/changed since you looked/)
    // nothing was written over the other founder's version
    expect(hq.state.autonomy.version).toBe(5)
    expect(baseVersionOf(saves(hq)[0])).toBe(0)
  })

  it("Discard restores the saved policy without a request", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    await editSentry(app)
    await app.user.click(levelButton(app, "Manual item", "Open PR"))
    const before = hq.sent.length
    await app.user.click(app.getByRole("button", { name: "Discard" }))
    expect(levelButton(app, "Sentry error", "Observe").getAttribute("aria-pressed")).toBe("true")
    expect(levelButton(app, "Manual item", "Observe").getAttribute("aria-pressed")).toBe("true")
    expect(app.queryByRole("button", { name: "Save changes" })).toBeNull()
    expect(hq.sent.length).toBe(before)
  })

  it("editing back to what is saved is not dirty", async () => {
    const app = await runner()
    await editSentry(app)
    expect(await app.findByRole("button", { name: "Save changes" })).toBeTruthy()
    await app.user.click(levelButton(app, "Sentry error", "Observe"))
    expect(app.queryByRole("button", { name: "Save changes" })).toBeNull()
  })

  it("a level above the ceiling cannot be pressed and the row says 'Waiting for a founder decision'", async () => {
    const a = autonomyPolicyFixture()
    const hq = createFakeHq({
      autonomy: {
        ...a,
        decisions: {
          ...a.decisions,
          levelCeiling: { ...a.decisions.levelCeiling, sentry: "observe" },
        },
      },
    })
    const app = await runner(hq)
    const open = levelButton(app, "Sentry error", "Open PR") as HTMLButtonElement
    expect(open.disabled).toBe(true)
    const row = open.closest("li") as HTMLElement
    expect(within(row).getByText("Waiting for a founder decision")).toBeTruthy()
    await app.user.click(open)
    expect(app.queryByRole("button", { name: "Save changes" })).toBeNull()
    expect(validations(hq)).toHaveLength(0)
  })

  it("one POST per Save click: two quick clicks in one tick send one request", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    await editSentry(app)
    const save = await saveReady(app)
    await act(async () => {
      save.click()
      save.click()
    })
    await app.findByText("Saved as version 1.")
    expect(saves(hq)).toHaveLength(1)
    // the second click of the tick was dropped, not answered with "Another change is in flight"
    expect(app.queryByRole("alert")).toBeNull()
    expect(app.container.textContent).not.toMatch(/Another change is in flight/)
  })

  it("nothing is written on load, focus, visibility, online or Retry", async () => {
    const hq = createFakeHq()
    let failed = false
    intercept(hq, async (path) => {
      if (path === POLICY && !failed) {
        failed = true
        return Response.json({ error: { code: "FORBIDDEN", message: "no" } }, { status: 403 })
      }
      return undefined
    })
    const app = await renderApp({ path: "/app/runner", hq })
    await app.findByRole("alert")
    await app.user.click(app.getByRole("button", { name: "Retry" }))
    await app.findByRole("heading", { name: "Autonomy by signal class" })
    act(() => {
      window.dispatchEvent(new Event("focus"))
      document.dispatchEvent(new Event("visibilitychange"))
      window.dispatchEvent(new Event("online"))
    })
    await flush()
    expect(posts(hq)).toHaveLength(0)
  })
})

describe("live validation: a read on edits only", () => {
  it("runs on no load and writes nothing: one POST per burst of typing, to the validation path, after a quiet moment", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    expect(validations(hq)).toHaveLength(0)
    const box = region(app, "Tests and gates by blast radius").getByLabelText(
      "Also gate these paths (one per line)",
    )
    await app.user.type(box, "ops/**")
    // not yet: a quiet moment first
    expect(validations(hq)).toHaveLength(0)
    await waitFor(() => expect(validations(hq)).toHaveLength(1), { timeout: 4000 })
    expect(validations(hq)[0]?.method).toBe("POST")
    expect(policyOf(validations(hq)[0]).tiers.tier1.paths).toEqual(["ops/**"])
    expect(saves(hq)).toHaveLength(0)
    expect(hq.state.autonomy.version).toBe(0)
  })

  it("adding payments/** to a Tier 2 path shows hq's violation beside the field and disables Save", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    const tiers = region(app, "Tests and gates by blast radius")
    await app.user.type(tiers.getByLabelText("Core journey paths (one per line)"), "payments/**")
    await waitFor(() => expect(tiers.getByText(/tiers\.tier2\.paths/)).toBeTruthy(), {
      timeout: 4000,
    })
    expect((app.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect(app.getByText(/1 problem to fix before saving/)).toBeTruthy()
    expect(saves(hq)).toHaveLength(0)
  })

  it("forced past the live check, hq's own refusal of payments/** in Tier 2 is shown beside the Tier 2 field", async () => {
    const hq = createFakeHq()
    // the live check says fine (as if it were skipped); the save is judged by the fake's real validator
    intercept(hq, async (path) =>
      path === VALIDATE ? Response.json({ ok: true, violations: [] }) : undefined,
    )
    const app = await runner(hq)
    const tiers = region(app, "Tests and gates by blast radius")
    await app.user.type(tiers.getByLabelText("Core journey paths (one per line)"), "payments/**")
    await app.user.click(await saveReady(app))
    const alert = await app.findByRole("alert")
    expect(alert.textContent).toMatch(/^Policy refused: tiers\.tier2\.paths/)
    expect(tiers.getByText(/^tiers\.tier2\.paths\.0: /)).toBeTruthy()
    expect(saves(hq)).toHaveLength(1)
    expect(hq.state.autonomy.version).toBe(0)
    expect(cachedPolicy(app)?.policy.tiers.tier2.paths).toEqual([])
  })

  it("while hq is still looking at an edit Save is off and the bar says so", async () => {
    const hq = createFakeHq()
    const hold = deferred()
    intercept(hq, (path) => (path === VALIDATE ? hold.promise.then(() => undefined) : undefined))
    const app = await runner(hq)
    await editSentry(app)
    const save = (await app.findByRole("button", { name: "Save changes" })) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    expect(app.getByText("Checking with hq")).toBeTruthy()
    hold.release()
    await waitFor(() => expect(save.disabled).toBe(false), { timeout: 4000 })
  })

  it("a reply for an older edit never replaces the verdict on a newer one", async () => {
    const hq = createFakeHq()
    const first = deferred()
    let calls = 0
    intercept(hq, (path) => {
      if (path !== VALIDATE) return undefined
      calls += 1
      // the first (older) check is slow and would say the policy is fine
      return calls === 1 ? first.promise.then(() => undefined) : undefined
    })
    const app = await runner(hq)
    const tiers = region(app, "Tests and gates by blast radius")
    await app.user.type(tiers.getByLabelText("Core journey paths (one per line)"), "docs/**")
    await waitFor(() => expect(calls).toBe(1), { timeout: 4000 })
    await app.user.type(
      tiers.getByLabelText("Core journey paths (one per line)"),
      "{Enter}payments/**",
    )
    await waitFor(() => expect(calls).toBe(2), { timeout: 4000 })
    await waitFor(() => expect(tiers.getByText(/tiers\.tier2\.paths/)).toBeTruthy(), {
      timeout: 4000,
    })
    first.release()
    await flush()
    expect(tiers.getByText(/tiers\.tier2\.paths/)).toBeTruthy()
    expect((app.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  it("when the check itself fails Save stays possible: hq checks again at the save", async () => {
    const hq = createFakeHq()
    intercept(hq, async (path) =>
      path === VALIDATE
        ? Response.json({ error: { code: "INTERNAL", message: "boom" } }, { status: 500 })
        : undefined,
    )
    const app = await runner(hq)
    await editSentry(app)
    await waitFor(
      () =>
        expect(
          (app.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled,
        ).toBe(false),
      { timeout: 8000 },
    )
    expect(app.getByText(/Could not check with hq/)).toBeTruthy()
  })
})

describe("budgets, reserve, notifications, tiers and sandbox", () => {
  const BOUNDS: [string, string, number][] = [
    ["Attempts per item", "attempts.perItem", 0],
    ["Attempts per item", "attempts.perItem", 11],
    ["Attempts per day", "attempts.perDay", 0],
    ["Attempts per day", "attempts.perDay", 201],
    ["Turn limit", "attempts.turnLimit", 0],
    ["Turn limit", "attempts.turnLimit", 201],
    ["Timeout", "attempts.timeoutMinutes", 0],
    ["Timeout", "attempts.timeoutMinutes", 121],
  ]

  for (const [label, path, value] of BOUNDS) {
    it(`${label} ${value} is refused as typed, in words, with Save disabled and nothing sent to hq`, async () => {
      const hq = createFakeHq()
      const app = await runner(hq)
      const input = region(app, "Budgets per attempt").getByLabelText(label)
      fireEvent.change(input, { target: { value: String(value) } })
      const field = input.closest("[data-field]") as HTMLElement
      expect(
        within(field).getByText(
          new RegExp(`^${path.replace(".", "\\.")}: .*whole number from \\d+ to \\d+`),
        ),
      ).toBeTruthy()
      expect(
        (app.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled,
      ).toBe(true)
      await pastQuietMoment()
      expect(validations(hq)).toHaveLength(0)
      expect(saves(hq)).toHaveLength(0)
    })
  }

  it("a value inside its bounds reaches the request: attempts per day 55", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    fireEvent.change(region(app, "Budgets per attempt").getByLabelText("Attempts per day"), {
      target: { value: "55" },
    })
    await app.user.click(await saveReady(app))
    await app.findByText("Saved as version 1.")
    expect(policyOf(saves(hq)[0]).attempts).toEqual({
      perItem: 3,
      perDay: 55,
      turnLimit: 60,
      timeoutMinutes: 20,
    })
  })

  it("headroom reserve 30 is sent as headroomReservePercent 30", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    fireEvent.change(region(app, "Plan headroom").getByLabelText("Reserve"), {
      target: { value: "30" },
    })
    await app.user.click(await saveReady(app))
    await app.findByText("Saved as version 1.")
    expect(policyOf(saves(hq)[0]).headroomReservePercent).toBe(30)
  })

  it("notifications and sandbox controls save, and carry 'Recorded, not enforced'", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    expect(
      region(app, "Heartbeat and notifications").getByText(
        "Recorded, not enforced: no push relay yet",
      ),
    ).toBeTruthy()
    expect(
      region(app, "Sandbox for every attempt").getByText("Recorded, not enforced"),
    ).toBeTruthy()
    await app.user.click(
      within(app.getByRole("group", { name: "Notify for Factory silent" })).getByRole("button", {
        name: "Off",
      }),
    )
    await app.user.click(region(app, "Sandbox for every attempt").getByLabelText("Edit"))
    await app.user.click(await saveReady(app))
    await app.findByText("Saved as version 1.")
    const policy = policyOf(saves(hq)[0])
    expect(policy.notifications.factory_silent).toBe("off")
    expect(policy.notifications.tier1_approval).toBe("push")
    expect(policy.sandboxTools).not.toContain("Edit")
    expect(policy.sandboxTools).toHaveLength(7)
  })

  it("turn limit and timeout read Enforced or Recorded, not enforced exactly as autonomy.enforcement says", async () => {
    const a = autonomyPolicyFixture()
    const hq = createFakeHq({
      autonomy: {
        ...a,
        enforcement: { ...a.enforcement, turnLimit: "enforced", timeoutMinutes: "recorded" },
      },
    })
    const app = await runner(hq)
    const budgets = region(app, "Budgets per attempt")
    const of = (label: string) =>
      budgets.getByLabelText(label).closest("[data-field]")?.textContent ?? ""
    expect(of("Turn limit")).toContain("Enforced")
    expect(of("Timeout")).toContain("Recorded, not enforced")
    expect(of("Attempts per item")).toContain("Enforced")
  })

  it("the Tier 1 globs are shown and cannot be edited; an added Tier 1 path is saved", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    const tiers = region(app, "Tests and gates by blast radius")
    const builtIn = tiers.getByRole("list", { name: "Built-in Tier 1 paths" })
    expect(
      within(builtIn)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(autonomyPolicyFixture().neverAutoMerge)
    expect(builtIn.querySelector("input, textarea, button")).toBeNull()
    await app.user.type(tiers.getByLabelText("Also gate these paths (one per line)"), "ops/**")
    await app.user.click(await saveReady(app))
    await app.findByText("Saved as version 1.")
    expect(policyOf(saves(hq)[0]).tiers.tier1.paths).toEqual(["ops/**"])
  })

  it("a policy saved never changes a field the screen does not edit: flags, auto-merge size and default minutes travel as loaded", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    await editSentry(app)
    await app.user.click(await saveReady(app))
    await app.findByText("Saved as version 1.")
    const sent = policyOf(saves(hq)[0])
    const loaded = autonomyPolicyFixture().policy
    expect(sent.flags).toEqual(loaded.flags)
    expect(sent.flags.defaultAfterMinutes).toBe(25)
    expect(sent.autoMerge).toEqual(loaded.autoMerge)
    expect(sent.tiers).toEqual(loaded.tiers)
    expect(sent.attempts).toEqual(loaded.attempts)
  })

  it("Save on the Runner screen sends guardrails unchanged (a limit a founder tightened to 5 included) and never invalid_shape", async () => {
    const a = autonomyPolicyFixture()
    const tightened = structuredClone(a.policy.guardrails)
    tightened.changeFailRate.limit = 5
    const hq = createFakeHq({ autonomy: { ...a, policy: { ...a.policy, guardrails: tightened } } })
    const app = await runner(hq)
    await editSentry(app)
    await app.user.click(await saveReady(app))
    await app.findByText("Saved as version 1.")
    expect(saves(hq)).toHaveLength(1)
    const sent = policyOf(saves(hq)[0])
    expect(sent.guardrails).toEqual(tightened)
    expect(sent.guardrails.changeFailRate.limit).toBe(5)
    expect(app.queryByText(/invalid_shape|missing or is not the kind/)).toBeNull()
    expect(hq.state.autonomy.policy.guardrails).toEqual(tightened)
  })

  it("lowering attempts per item warns that an item may be stranded; the effective limit is stated", async () => {
    const app = await runner()
    const budgets = region(app, "Budgets per attempt")
    expect(budgets.getByText(/Effective limit: 3 attempts per item/)).toBeTruthy()
    expect(budgets.queryByText(/stranded/i)).toBeNull()
    fireEvent.change(budgets.getByLabelText("Attempts per item"), { target: { value: "2" } })
    expect(budgets.getByText(/may be stranded/i)).toBeTruthy()
    fireEvent.change(budgets.getByLabelText("Attempts per item"), { target: { value: "4" } })
    expect(budgets.queryByText(/stranded/i)).toBeNull()
  })
})

describe("the kill switch on this screen", () => {
  it("'Pause all agents' is in the header and pauses with one POST", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    const header = within(app.getByRole("banner"))
    await app.user.click(await header.findByRole("button", { name: "Pause all agents" }))
    expect(hq.sent.filter((s) => s.path === PAUSE)).toHaveLength(0)
    await app.user.click(header.getByRole("button", { name: "Pause now" }))
    await header.findByRole("button", { name: "Resume agents" })
    expect(hq.sent.filter((s) => s.path === PAUSE)).toHaveLength(1)
    // the promise the pause copy makes is kept here: Resume is on this screen
    expect(header.getByText(/Paused .* by a founder/)).toBeTruthy()
  })

  it("a save in flight does not block the kill switch (its own lock)", async () => {
    const hq = createFakeHq()
    const hold = deferred()
    intercept(hq, (path, init) =>
      path === POLICY && init?.method === "POST" ? hold.promise.then(() => undefined) : undefined,
    )
    const app = await runner(hq)
    await editSentry(app)
    await app.user.click(await saveReady(app))
    await app.findByRole("button", { name: "Saving" })
    const header = within(app.getByRole("banner"))
    await app.user.click(await header.findByRole("button", { name: "Pause all agents" }))
    await app.user.click(header.getByRole("button", { name: "Pause now" }))
    await header.findByRole("button", { name: "Resume agents" })
    hold.release()
    await app.findByText("Saved as version 1.")
  })
})

describe("the edges of the screen", () => {
  it("a non-founder sees the gate's explanation and never a control, and nothing of the screen is requested", async () => {
    const hq = createFakeHq({ caller: "non-founder" })
    const app = await renderApp({ path: "/app/runner", hq })
    expect(await app.findByText("Founders only")).toBeTruthy()
    expect(
      app.queryByRole("button", { name: /Pause all agents|Resume agents|Save changes|Open PR/ }),
    ).toBeNull()
    expect(app.queryByRole("heading", { name: "Autonomy by signal class" })).toBeNull()
    expect(hq.sent.map((s) => s.path).sort()).toEqual(["/api/auth/get-session", "/v1/status"])
  })

  it("a refused hq shows the refusal panel, not the screen", async () => {
    const app = await renderApp({ path: "/app/runner", hq: createFakeHq({ caller: "refused" }) })
    expect(await app.findByText("hq refused to start")).toBeTruthy()
    expect(app.queryByRole("heading", { name: "Autonomy by signal class" })).toBeNull()
  })

  it("a 403 on the policy read (not a founder after all) shows the error and no control", async () => {
    const hq = createFakeHq()
    intercept(hq, async (path) =>
      path === POLICY
        ? Response.json({ error: { code: "FORBIDDEN", message: "Founders only" } }, { status: 403 })
        : undefined,
    )
    const app = await renderApp({ path: "/app/runner", hq })
    const alert = await app.findByRole("alert")
    expect(alert.textContent).toContain("Founders only")
    expect(app.queryByRole("button", { name: "Open PR" })).toBeNull()
    expect(app.queryByRole("button", { name: "Save changes" })).toBeNull()
  })

  it("loading shows a loading block until the autonomy policy answers, with the header and the kill switch", async () => {
    const hq = createFakeHq()
    const hold = deferred()
    intercept(hq, (path) => (path === POLICY ? hold.promise.then(() => undefined) : undefined))
    const app = await renderApp({ path: "/app/runner", hq })
    expect(await app.findByText("Loading runner and policy")).toBeTruthy()
    expect(app.queryByRole("button", { name: "Open PR" })).toBeNull()
    expect(await app.findByRole("button", { name: "Pause all agents" })).toBeTruthy()
    hold.release()
    expect(await app.findByRole("heading", { name: "Autonomy by signal class" })).toBeTruthy()
  })

  it("the change log's failure does not hide the editor, and says so in its own place", async () => {
    const hq = createFakeHq()
    intercept(hq, async (path) =>
      path === "/v1/autonomy/policy/changes"
        ? Response.json({ error: { code: "FORBIDDEN", message: "no" } }, { status: 403 })
        : undefined,
    )
    const app = await runner(hq)
    expect(await region(app, "Change log").findByText(/Could not read the change log/)).toBeTruthy()
    expect(levelButton(app, "Sentry error", "Open PR")).toBeTruthy()
  })

  it("the change log is plain text: a note and a value with markup are not HTML", async () => {
    const hq = createFakeHq({
      policyChanges: [
        {
          version: 1,
          at: "2026-11-17T08:00:00.000Z",
          by: "founder-1",
          note: "<b>bold</b> [l](http://x) <img src=x onerror=1>",
          changes: [
            { path: "tiers.tier1.checks", before: "<i>a</i>", after: "<script>1</script>" },
          ],
        },
      ],
    })
    const app = await runner(hq)
    const log = await region(app, "Change log").findByText(/<b>bold<\/b>/)
    expect(log).toBeTruthy()
    expect(
      app.container.querySelector("main b, main img, main i, main script, main a[href='http://x']"),
    ).toBeNull()
  })

  it("has no inline style, passes the a11y check dirty and with a violation, and every control is 44 px", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    const tiers = region(app, "Tests and gates by blast radius")
    await app.user.type(tiers.getByLabelText("Core journey paths (one per line)"), "payments/**")
    await waitFor(() => expect(tiers.getByText(/tiers\.tier2\.paths/)).toBeTruthy(), {
      timeout: 4000,
    })
    const main = app.container.querySelector("main") as HTMLElement
    expect(main.querySelector("[style]")).toBeNull()
    for (const el of main.querySelectorAll(
      "button, input[type=number], input[type=text], textarea",
    )) {
      expect(el.className, el.outerHTML.slice(0, 80)).toContain("min-h-touch")
    }
    await expectNoA11yViolations(main.innerHTML)
  })

  it("at phone width nothing forces a horizontal scroll: the columns wrap and long text breaks", async () => {
    const app = await runner()
    const main = app.container.querySelector("main") as HTMLElement
    expect(main.innerHTML).toContain("flex-wrap")
    expect(main.innerHTML).toContain("wrap-anywhere")
    expect(main.querySelector("[class*='w-[1']")).toBeNull()
    expect(main.querySelector(".overflow-x-scroll, .overflow-x-auto")).toBeNull()
  })
})

describe("the stored policy cannot be read: the repair path", () => {
  const UNREADABLE = { version: 7 }
  const broken = (over: Parameters<typeof createFakeHq>[0] = {}) =>
    createFakeHq({ autonomyUnreadable: UNREADABLE, ...over })

  async function repairScreen(hq: FakeHq): Promise<App> {
    const app = await renderApp({ path: "/app/runner", hq })
    await app.findByRole("heading", { name: "The stored policy cannot be read" })
    return app
  }

  it("shows hq's words, no editor and no Save, at once (a 500 is not retried for seconds)", async () => {
    const hq = broken()
    const app = await repairScreen(hq)
    expect(
      app.getByText(/The stored policy is unreadable: version 7 does not match the policy shape/),
    ).toBeTruthy()
    expect(app.getByText(/Agents are refused until it reads again/)).toBeTruthy()
    expect(app.queryByRole("button", { name: "Open PR" })).toBeNull()
    expect(app.queryByRole("button", { name: "Save changes" })).toBeNull()
    expect(gets(hq)).toHaveLength(1)
    expect(posts(hq)).toHaveLength(0)
  })

  it("the kill switch is still there and works (it reads the status, not the policy)", async () => {
    const hq = broken()
    const app = await repairScreen(hq)
    const header = within(app.getByRole("banner"))
    await app.user.click(await header.findByRole("button", { name: "Pause all agents" }))
    await app.user.click(header.getByRole("button", { name: "Pause now" }))
    await header.findByRole("button", { name: "Resume agents" })
    expect(hq.sent.filter((s) => s.path === PAUSE)).toHaveLength(1)
  })

  it("an already paused hq shows Resume on this screen, and resuming is one POST", async () => {
    const a = autonomyPolicyFixture({
      pause: { paused: true, since: "2026-11-17T10:00:00.000Z", by: "founder-1", note: null },
    })
    const hq = broken({ autonomy: a })
    const app = await repairScreen(hq)
    const header = within(app.getByRole("banner"))
    await app.user.click(await header.findByRole("button", { name: "Resume agents" }))
    await header.findByRole("button", { name: "Pause all agents" })
    expect(hq.sent.filter((s) => s.path === RESUME)).toHaveLength(1)
  })

  it("the first click asks and sends nothing; the confirmation repairs with one POST that names the version twice", async () => {
    const hq = broken()
    const app = await repairScreen(hq)
    await app.user.click(app.getByRole("button", { name: "Repair the stored policy" }))
    expect(saves(hq)).toHaveLength(0)
    // the question says, in plain words, that nothing of version 7 carries over
    expect(app.getByText(/Nothing in version 7 carries over/)).toBeTruthy()
    expect(app.getByText(/which can be higher than what was stored/)).toBeTruthy()
    expect(app.getByText("Version 7 stays in the history but is not applied.")).toBeTruthy()
    expect(app.getByText("Review the policy after the repair.")).toBeTruthy()
    await app.user.click(app.getByRole("button", { name: "Replace with the defaults" }))
    await app.findByRole("heading", { name: "Autonomy by signal class" })
    expect(saves(hq)).toHaveLength(1)
    const body = saves(hq)[0]?.body as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(["baseVersion", "policy", "replaceUnreadable"])
    expect(body.baseVersion).toBe(7)
    expect(body.replaceUnreadable).toBe(7)
    expect(body.policy).toEqual(DEFAULT_POLICY)
    expect(hq.state.autonomyUnreadable).toBeNull()
    // the normal editor is back and reads version 8, with a word to the founder
    expect(cachedPolicy(app)?.version).toBe(8)
    expect(
      (await app.findByText(/^Repaired: version 8 replaced the unreadable version 7/)).tagName,
    ).toBe("OUTPUT")
    expect(app.queryByRole("alert")).toBeNull()
    // the word goes at the first edit
    await editSentry(app)
    expect(app.queryByText(/^Repaired: version 8/)).toBeNull()
  })

  it("Cancel closes the question and sends nothing", async () => {
    const hq = broken()
    const app = await repairScreen(hq)
    await app.user.click(app.getByRole("button", { name: "Repair the stored policy" }))
    await app.user.click(app.getByRole("button", { name: "Cancel" }))
    expect(saves(hq)).toHaveLength(0)
    expect(app.getByRole("button", { name: "Repair the stored policy" })).toBeTruthy()
  })

  it("two quick clicks on the confirmation send one POST", async () => {
    const hq = broken()
    const app = await repairScreen(hq)
    await app.user.click(app.getByRole("button", { name: "Repair the stored policy" }))
    const confirm = app.getByRole("button", { name: "Replace with the defaults" })
    await act(async () => {
      confirm.click()
      confirm.click()
    })
    await app.findByRole("heading", { name: "Autonomy by signal class" })
    expect(saves(hq)).toHaveLength(1)
  })

  it("a refused repair shows hq's words and sends no second request; the screen stays on the repair", async () => {
    const hq = broken()
    const app = await repairScreen(hq)
    await app.user.click(app.getByRole("button", { name: "Repair the stored policy" }))
    hq.state.nextError = {
      status: 400,
      body: {
        error: { code: "BAD_REQUEST", message: "Policy refused: attempts.perDay: <b>no</b>" },
      },
    }
    await app.user.click(app.getByRole("button", { name: "Replace with the defaults" }))
    const alert = await app.findByRole("alert")
    expect(alert.textContent).toBe("Policy refused: attempts.perDay: <b>no</b>")
    expect(saves(hq)).toHaveLength(1)
    expect(app.getByRole("heading", { name: "The stored policy cannot be read" })).toBeTruthy()
  })

  it("a stale repair (another founder repaired it first) says it changed since you looked and reloads", async () => {
    const hq = broken()
    const app = await repairScreen(hq)
    await app.user.click(app.getByRole("button", { name: "Repair the stored policy" }))
    // someone else repaired it meanwhile: the stored version is now readable at 8
    hq.state.autonomyUnreadable = null
    hq.state.autonomy.version = 8
    await app.user.click(app.getByRole("button", { name: "Replace with the defaults" }))
    await app.findByRole("heading", { name: "Autonomy by signal class" })
    expect(saves(hq)).toHaveLength(1)
    expect(cachedPolicy(app)?.version).toBe(8)
    // the editor opens with hq's words and the plain line, not in silence
    const notice = await app.findByText(/changed since you looked/)
    expect(notice.tagName).toBe("OUTPUT")
    expect(notice.textContent).toContain("The policy changed since you loaded it")
    expect(notice.textContent).toContain("Nothing was saved")
  })

  it("a generic 500 is the error panel with Retry, never the repair", async () => {
    const hq = createFakeHq()
    intercept(hq, async (path) =>
      path === POLICY
        ? Response.json({ error: { code: "INTERNAL", message: "boom" } }, { status: 500 })
        : undefined,
    )
    const app = await renderApp({ path: "/app/runner", hq, queryClient: fast() })
    expect(await app.findByRole("button", { name: "Retry" }, { timeout: 5000 })).toBeTruthy()
    expect(app.queryByRole("heading", { name: "The stored policy cannot be read" })).toBeNull()
    expect(app.queryByRole("button", { name: "Repair the stored policy" })).toBeNull()
  })

  it("an unreadable policy whose version hq does not name offers no repair", async () => {
    const hq = createFakeHq()
    intercept(hq, async (path) =>
      path === POLICY
        ? Response.json(
            {
              error: {
                code: "INTERNAL",
                message: "The stored policy is unreadable: it is stored at version -1",
              },
            },
            { status: 500 },
          )
        : undefined,
    )
    const app = await repairScreen(hq)
    expect(app.queryByRole("button", { name: "Repair the stored policy" })).toBeNull()
    expect(app.getByText(/hq did not name the stored version/)).toBeTruthy()
  })

  it("a normal save never carries replaceUnreadable", async () => {
    const hq = createFakeHq()
    const app = await runner(hq)
    await editSentry(app)
    await app.user.click(await saveReady(app))
    await app.findByText("Saved as version 1.")
    expect(Object.keys(saves(hq)[0]?.body as object)).not.toContain("replaceUnreadable")
  })

  it("is plain text, 44 px, with no inline style, and passes the a11y check", async () => {
    const hq = createFakeHq()
    intercept(hq, async (path) =>
      path === POLICY
        ? Response.json(
            {
              error: {
                code: "INTERNAL",
                message: "The stored policy is unreadable: <b>version 7</b> version 7",
              },
            },
            { status: 500 },
          )
        : undefined,
    )
    const app = await repairScreen(hq)
    const main = app.container.querySelector("main") as HTMLElement
    expect(main.querySelector("b")).toBeNull()
    expect(main.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(main.innerHTML)
  })
})

/** A client that does not wait between retries: the generic-500 test needs the query to give up quickly. */
function fast() {
  const queryClient = createQueryClient()
  queryClient.setDefaultOptions({
    ...queryClient.getDefaultOptions(),
    queries: { ...queryClient.getDefaultOptions().queries, retryDelay: 0 },
  })
  return queryClient
}
