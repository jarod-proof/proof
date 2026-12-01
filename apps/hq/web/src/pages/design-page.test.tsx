// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { fireEvent, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import type { DesignDetail, DesignVersion } from "../api/schemas"
import {
  checklistSvg,
  DESIGN_SHAS,
  designFixture,
  designsFixture,
  designVersionFixture,
  mockDesignsFixture,
} from "../test/fixtures"
import { renderInRouter } from "../test/render"
import { type DesignActions, DesignPage } from "./design-page"

const SHA3 = DESIGN_SHAS.checklist.v3
const SHA7 = SHA3.slice(0, 7)
const summary = (d: DesignDetail) => ({
  id: d.id,
  slug: d.slug,
  name: d.name,
  path: d.path,
  status: d.status,
  openComments: d.openComments,
  newestVersion: d.newestVersion,
})

function actionsOf(overrides: Partial<DesignActions> = {}): DesignActions {
  return {
    onSelectVersion: vi.fn(),
    onCompare: vi.fn(),
    onComment: vi.fn(),
    onResolve: vi.fn(),
    onAccept: vi.fn(),
    onRequestDesign: vi.fn(),
    pending: null,
    error: null,
    ...overrides,
  }
}

type Props = Parameters<typeof DesignPage>[0]

async function show(
  overrides: Partial<Props> = {},
  options: { design?: DesignDetail; version?: number } = {},
) {
  const design = options.design ?? designFixture()
  const selected = options.version ?? design.newestVersion ?? 0
  const actions = overrides.actions ?? actionsOf()
  const view = await renderInRouter(
    <DesignPage
      designs={designsFixture().map(summary)}
      design={design}
      version={
        selected === 0
          ? null
          : designVersionFixture({ number: selected, content: checklistSvg(selected) })
      }
      compare={null}
      mode="image"
      selectedVersion={selected}
      pickup="ask"
      founder={{ id: "user-1", name: "Founder" }}
      {...overrides}
      actions={actions}
    />,
  )
  return { view, actions, user: userEvent.setup() }
}

/** The design with its newest version changed. */
const withVersion = (patch: Partial<DesignVersion>, base = designFixture()): DesignDetail => ({
  ...base,
  versions: base.versions.map((v) => (v.number === base.newestVersion ? { ...v, ...patch } : v)),
})

describe("DesignPage header", () => {
  it("shows the design name, its path and the branch of the selected version, the versions, Compare and Accept", async () => {
    const { view } = await show()
    expect(view.getByRole("heading", { level: 1, name: "Onboarding checklist" })).toBeTruthy()
    expect(
      view.getByText(
        "design/onboarding-checklist.svg · branch agent/design-onboarding-checklist-v3",
      ),
    ).toBeTruthy()
    const group = view.getByRole("group", { name: "Versions" })
    expect(within(group).getByRole("button", { name: "v3" }).getAttribute("aria-pressed")).toBe(
      "true",
    )
    expect(view.getByRole("button", { name: "Compare with v2" })).toBeTruthy()
    expect(view.getByRole("button", { name: "Accept v3" })).toBeTruthy()
  })

  it("shows the branch of the version that is selected", async () => {
    const { view } = await show({}, { version: 1 })
    expect(view.getByText(/branch agent\/design-onboarding-checklist-v1$/)).toBeTruthy()
  })

  it("selects another version from the group", async () => {
    const { view, user, actions } = await show()
    await user.click(view.getByRole("button", { name: "v2" }))
    expect(actions.onSelectVersion).toHaveBeenCalledWith(2)
  })

  it("has no Compare button on v1", async () => {
    const { view } = await show({}, { version: 1 })
    expect(view.queryByRole("button", { name: /Compare with/ })).toBeNull()
  })

  it("asks for the comparison with the version before, and again to close it", async () => {
    const { view, user, actions } = await show()
    const compare = view.getByRole("button", { name: "Compare with v2" })
    expect(compare.getAttribute("aria-pressed")).toBe("false")
    await user.click(compare)
    expect(actions.onCompare).toHaveBeenCalledWith(2)
  })

  it("shows the comparison in place of the preview, and the button pressed", async () => {
    const from = designVersionFixture({ number: 2, content: "a\nb", branch: "agent/design-x-v2" })
    const to = designVersionFixture({ number: 3, content: "a\nc", branch: "agent/design-x-v3" })
    const { view, user, actions } = await show({ compare: { from, to }, comparing: 2 })
    expect(view.getByRole("button", { name: "Compare with v2" }).getAttribute("aria-pressed")).toBe(
      "true",
    )
    expect(view.getByRole("region", { name: "Comparison v2 to v3" })).toBeTruthy()
    expect(view.queryByRole("region", { name: "Preview" })).toBeNull()
    await user.click(view.getByRole("button", { name: "Compare with v2" }))
    expect(actions.onCompare).toHaveBeenCalledWith(null)
  })

  it("says the comparison is loading while its two files are read", async () => {
    const { view } = await show({ compare: null, comparing: 2 })
    expect(view.getByText("Loading the comparison")).toBeTruthy()
  })
})

describe("DesignPage Accept", () => {
  it("asks first (nothing is sent), naming the sha, then sends one accept with the version and the full head", async () => {
    const { view, user, actions } = await show()
    await user.click(view.getByRole("button", { name: "Accept v3" }))
    expect(actions.onAccept).not.toHaveBeenCalled()
    expect(
      view.getByText(
        `This records your decision. Nothing is merged; check on GitHub that the pull request head is ${SHA7}, then merge it there.`,
      ),
    ).toBeTruthy()
    // the confirmation asks for no note: hq does not store one
    const fieldset = view.getByRole("group", { name: "Accept v3" })
    expect(within(fieldset).queryByRole("textbox")).toBeNull()
    await user.click(within(fieldset).getByRole("button", { name: `Accept v3 at ${SHA7}` }))
    expect(actions.onAccept).toHaveBeenCalledTimes(1)
    expect(actions.onAccept).toHaveBeenCalledWith({ versionNumber: 3, headSha: SHA3 })
    // exactly the two keys
    expect(Object.keys((actions.onAccept as ReturnType<typeof vi.fn>).mock.calls[0]?.[0])).toEqual([
      "versionNumber",
      "headSha",
    ])
  })

  it("can be cancelled without sending", async () => {
    const { view, user, actions } = await show()
    await user.click(view.getByRole("button", { name: "Accept v3" }))
    await user.click(view.getByRole("button", { name: "Cancel" }))
    expect(actions.onAccept).not.toHaveBeenCalled()
    expect(view.getByRole("button", { name: "Accept v3" })).toBeTruthy()
  })

  it("is disabled with its reason when no open pull request is recorded", async () => {
    for (const patch of [
      { pullRequest: null },
      {
        pullRequest: designFixture().versions[2]?.pullRequest && {
          ...(designFixture().versions[2]?.pullRequest as object),
          state: "closed" as const,
        },
      },
    ]) {
      const { view } = await show({}, { design: withVersion(patch as Partial<DesignVersion>) })
      const accept = view.getByRole("button", { name: "Accept v3" }) as HTMLButtonElement
      expect(accept.disabled).toBe(true)
      const reason = view.getByText("No open pull request is recorded for this version.")
      expect(accept.getAttribute("aria-describedby")).toBe(reason.id)
      view.unmount()
    }
  })

  it("is disabled with the moved reason, and the preview names both heads", async () => {
    const moved = "9f".repeat(20)
    const base = designFixture()
    const pr = base.versions[2]?.pullRequest
    if (!pr) throw new Error("fixture has a pull request")
    const { view } = await show(
      {},
      { design: withVersion({ moved: true, pullRequest: { ...pr, headSha: moved } }) },
    )
    const accept = view.getByRole("button", { name: "Accept v3" }) as HTMLButtonElement
    expect(accept.disabled).toBe(true)
    expect(
      view.getByText(
        "The pull request moved since this version was recorded; ask the agent to record it again",
      ),
    ).toBeTruthy()
    expect(
      within(view.getByRole("region", { name: "Preview" })).getByText(
        `Preview is of ${SHA7}; the pull request moved to ${moved.slice(0, 7)}. The pull request on GitHub is the source of truth.`,
      ),
    ).toBeTruthy()
  })

  it("names the sha the preview shows when nothing moved", async () => {
    const { view } = await show()
    expect(
      within(view.getByRole("region", { name: "Preview" })).getByText(`Preview of v3 at ${SHA7}`),
    ).toBeTruthy()
  })

  it("is disabled while another version waits to be merged", async () => {
    const base = designFixture()
    const design: DesignDetail = {
      ...base,
      versions: base.versions.map((v) =>
        v.number === 2
          ? {
              ...v,
              accepted: { by: "user-1", at: "2026-11-17T09:30:00.000Z", headSha: v.headSha },
              pullRequest: {
                number: 213,
                url: "https://github.com/acme/web/pull/213",
                state: "open" as const,
                mergedAt: null,
                headSha: v.headSha,
              },
            }
          : v,
      ),
    }
    const { view } = await show({}, { design })
    expect((view.getByRole("button", { name: "Accept v3" }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    expect(view.getByText("Merge or close the pull request of v2 first.")).toBeTruthy()
  })

  it("reads the acceptance, with the pull request link, once a version is accepted", async () => {
    const { view } = await show(
      {},
      {
        design: withVersion({
          accepted: { by: "user-1", at: "2026-11-17T10:00:00.000Z", headSha: SHA3 },
        }),
      },
    )
    expect(view.queryByRole("button", { name: /^Accept v3/ })).toBeNull()
    expect(view.getByText(`Accepted by Founder for ${SHA7}; merge it on GitHub`)).toBeTruthy()
    expect(view.getByRole("link", { name: "Pull request #214" }).getAttribute("href")).toBe(
      "https://github.com/acme/web/pull/214",
    )
  })

  it("does not show a user id: another founder's acceptance reads 'a founder'", async () => {
    const { view } = await show(
      {},
      {
        design: withVersion({
          accepted: { by: "00000000-aaaa", at: "2026-11-17T10:00:00.000Z", headSha: SHA3 },
        }),
      },
    )
    expect(view.getByText(`Accepted by a founder for ${SHA7}; merge it on GitHub`)).toBeTruthy()
    expect(view.container.textContent).not.toContain("00000000-aaaa")
  })

  it("reads Merged once the accepted pull request merged", async () => {
    const [, checkout] = mockDesignsFixture()
    const { view } = await show({}, { design: checkout as DesignDetail })
    expect(view.queryByRole("button", { name: /^Accept/ })).toBeNull()
    expect(view.getByText(/Accepted by Founder for f6f6f6f/)).toBeTruthy()
    expect(view.getByText("Merged")).toBeTruthy()
  })

  it("shows a version merged at a head nobody accepted as merged without acceptance, with no Accept button", async () => {
    const base = designFixture()
    const pr = base.versions[2]?.pullRequest
    if (!pr) throw new Error("fixture has a pull request")
    const design = withVersion({
      moved: true,
      accepted: null,
      pullRequest: {
        ...pr,
        state: "merged",
        mergedAt: "2026-11-17T11:00:00.000Z",
        headSha: "8e".repeat(20),
      },
    })
    const { view } = await show({}, { design })
    expect(view.queryByRole("button", { name: /Accept v3/ })).toBeNull()
    expect(
      view.getByText(
        "The pull request was merged on GitHub at a head you never accepted. It was merged without your acceptance.",
      ),
    ).toBeTruthy()
    expect(view.getByRole("link", { name: "Pull request #214" })).toBeTruthy()
  })

  it("sends nothing while another write is on its way", async () => {
    const { view, user, actions } = await show({ actions: actionsOf({ pending: "resolve:x" }) })
    expect((view.getByRole("button", { name: "Accept v3" }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    await user.click(view.getByRole("button", { name: "Accept v3" }))
    expect(actions.onAccept).not.toHaveBeenCalled()
  })
})

describe("DesignPage states", () => {
  it("says the agent is drafting, with no preview, no versions and no Accept, for a design with no version", async () => {
    const [, , billing] = mockDesignsFixture()
    const { view } = await show(
      { mode: "link-out", version: null, designs: mockDesignsFixture().map(summary) },
      { design: billing as DesignDetail },
    )
    expect(view.queryByRole("group", { name: "Versions" })).toBeNull()
    expect(view.queryByRole("button", { name: /Accept|Compare/ })).toBeNull()
    expect(
      within(view.getByRole("region", { name: "Preview" })).getByText("Nothing to preview yet."),
    ).toBeTruthy()
    expect(view.getAllByText("agent drafting v1").length).toBeGreaterThan(0)
    expect(view.getByText("design/settings-billing.html")).toBeTruthy()
    expect(
      (view.getByRole("textbox", { name: "Comment or ask the design agent" }) as HTMLInputElement)
        .disabled,
    ).toBe(true)
  })

  it("tells a founder with PICKUP ask that the agent has to be asked", async () => {
    const [, , billing] = mockDesignsFixture()
    const ask = await show(
      { pickup: "ask", version: null, mode: "link-out" },
      { design: billing as DesignDetail },
    )
    expect(
      ask.view.getByText("Waiting for the agent. Ask it in Slack to pick up open requests."),
    ).toBeTruthy()
    ask.view.unmount()
    const dispatch = await show(
      { pickup: "dispatch", version: null, mode: "link-out" },
      { design: billing as DesignDetail },
    )
    expect(dispatch.view.queryByText(/Ask it in Slack/)).toBeNull()
    dispatch.view.unmount()
    const reviewing = await show({ pickup: "ask" })
    expect(reviewing.view.queryByText(/Ask it in Slack/)).toBeNull()
  })

  it("says the file is loading, or why it could not be read", async () => {
    const loading = await show({ version: null })
    expect(
      within(loading.view.getByRole("region", { name: "Preview" })).getByText("Loading the file"),
    ).toBeTruthy()
    loading.view.unmount()
    const failed = await show({
      version: null,
      versionError: "hq had a problem. Retry in a moment.",
    })
    expect(
      within(failed.view.getByRole("region", { name: "Preview" })).getByRole("alert").textContent,
    ).toContain("hq had a problem")
  })

  it("shows a write's refusal where it can be seen", async () => {
    const { view } = await show({
      actions: actionsOf({ error: "The version changed since you looked. Look again." }),
    })
    expect(view.getByRole("alert").textContent).toBe(
      "The version changed since you looked. Look again.",
    )
  })

  it("lists the files with a Request design button beside the open design", async () => {
    const { view, user, actions } = await show()
    const nav = view.getByRole("navigation", { name: "Design files" })
    expect(within(nav).getAllByRole("link")).toHaveLength(2)
    await user.click(within(nav).getByRole("button", { name: "Request design" }))
    await user.type(within(nav).getByLabelText("Name"), "Pricing")
    await user.click(within(nav).getByRole("button", { name: "Send request" }))
    expect(actions.onRequestDesign).toHaveBeenCalledWith({
      name: "Pricing",
      slug: "pricing",
      extension: "svg",
    })
  })
})

describe("DesignPage pins and comments", () => {
  it("draws the five pins on the svg at the mock's anchors, labelled by state", async () => {
    const { view } = await show()
    const preview = within(view.getByRole("region", { name: "Preview" }))
    const pins = preview.getAllByRole("button", { name: /^Comment \d/ })
    expect(pins.map((p) => p.getAttribute("aria-label"))).toEqual([
      "Comment 1, resolved",
      "Comment 2, resolved",
      "Comment 3, open",
      "Comment 4, resolved",
      "Comment 5, resolved",
    ])
    expect(pins[2]?.className).toContain("left-[95%]")
    expect(pins[2]?.className).toContain("top-[70%]")
  })

  it("draws no pin on v1, before any of the comments were made", async () => {
    const { view } = await show({}, { version: 1 })
    expect(view.queryByRole("button", { name: /^Comment \d, / })).toBeNull()
    // but their threads are all listed
    expect(view.getAllByRole("listitem", { name: /^Comment \d$/ })).toHaveLength(5)
  })

  it("draws no pin and no place-a-pin button on a text preview, and lists the anchors in the threads", async () => {
    const { view } = await show({
      mode: "text",
      version: designVersionFixture({ content: "<p>x</p>" }),
    })
    expect(view.queryByRole("button", { name: /^Comment \d, / })).toBeNull()
    expect(view.queryByRole("button", { name: "Place a pin" })).toBeNull()
    expect(view.getByText("Pinned at 95%, 70%")).toBeTruthy()
  })

  it("shows the pin before Send, sends it with the comment, and sends none when it is removed", async () => {
    const { view, user, actions } = await show()
    const place = view.getByRole("button", { name: "Place a pin" })
    vi.spyOn(place, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 400,
      height: 440,
      right: 400,
      bottom: 440,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    fireEvent.click(place, { clientX: 200, clientY: 220, detail: 1 })
    expect(view.getByTestId("draft-pin").className).toContain("left-[50%]")
    expect(view.getByText("Pin placed at 50%, 50%")).toBeTruthy()
    await user.type(view.getByRole("textbox", { name: "Comment or ask the design agent" }), "Here")
    await user.click(view.getByRole("button", { name: "Send" }))
    expect(actions.onComment).toHaveBeenCalledWith({ body: "Here", anchor: { x: 50, y: 50 } })
    await user.click(view.getByRole("button", { name: "Remove pin" }))
    expect(view.queryByTestId("draft-pin")).toBeNull()
    await user.click(view.getByRole("button", { name: "Send" }))
    // the text is still in the box (nothing wrote it away): sent again, now with no anchor
    expect(actions.onComment).toHaveBeenCalledTimes(2)
    expect(actions.onComment).toHaveBeenLastCalledWith({ body: "Here" })
  })

  it("marks the thread of a picked pin", async () => {
    const { view, user } = await show()
    await user.click(view.getByRole("button", { name: "Comment 3, open" }))
    expect(view.getByRole("listitem", { name: "Comment 3" }).getAttribute("aria-current")).toBe(
      "true",
    )
  })

  it("reads '4 resolved · 1 open' from the design's own counts", async () => {
    const { view } = await show()
    expect(view.getByText("4 resolved · 1 open")).toBeTruthy()
  })

  it("keeps the preview of an html file as text", async () => {
    const hostile = "<img src=x onerror=alert(1)>"
    const { view } = await show(
      { mode: "text", version: designVersionFixture({ content: hostile }) },
      { design: designsFixture()[1] as DesignDetail, version: 1 },
    )
    expect(view.container.querySelector("pre")?.textContent).toBe(hostile)
    expect(view.container.querySelector("main img, iframe")).toBeNull()
  })
})

describe("DesignPage markup", () => {
  it("has no inline style, no iframe and no accessibility violation; every control is 44 px", async () => {
    const { view, user } = await show()
    await user.click(view.getByRole("button", { name: "Accept v3" }))
    expect(view.container.querySelector("[style]")).toBeNull()
    expect(view.container.querySelector("iframe")).toBeNull()
    for (const c of view.container.querySelectorAll("a, button, input, select, textarea")) {
      expect(c.className, c.outerHTML).toContain("min-h-touch")
    }
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
