// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { mockDesignsFixture } from "../test/fixtures"
import { renderInRouter } from "../test/render"
import { DesignFileNav, RequestDesignForm, slugOf } from "./design-file-nav"

const designs = () =>
  mockDesignsFixture().map((d) => ({
    id: d.id,
    slug: d.slug,
    name: d.name,
    path: d.path,
    status: d.status,
    openComments: d.openComments,
    newestVersion: d.newestVersion,
  }))
const SPECS = [{ slug: "onboarding-checklist", title: "Onboarding checklist" }]

async function show(
  props: Partial<Parameters<typeof DesignFileNav>[0]> = {},
  onRequestDesign = vi.fn(),
) {
  const view = await renderInRouter(
    <DesignFileNav
      designs={designs()}
      currentSlug="onboarding-checklist"
      specOptions={SPECS}
      pending={false}
      disabledReason={null}
      onRequestDesign={onRequestDesign}
      {...props}
    />,
  )
  return { view, onRequestDesign, user: userEvent.setup() }
}

describe("DesignFileNav", () => {
  it("lists the mock's four files with their statuses in their tones, under 'design/'", async () => {
    const { view } = await show()
    const nav = view.getByRole("navigation", { name: "Design files" })
    expect(within(nav).getByRole("heading", { name: "design/" })).toBeTruthy()
    const rows = within(nav)
      .getAllByRole("link")
      .map((a) => [
        a.querySelector(".font-mono")?.textContent,
        a.querySelector("[data-status]")?.textContent,
        a.querySelector("[data-status]")?.className,
        a.getAttribute("href"),
      ])
    expect(rows).toEqual([
      [
        "onboarding-checklist.svg",
        "v3 in review · 1 open",
        expect.stringContaining("text-solar"),
        "/app/designs/onboarding-checklist",
      ],
      [
        "checkout-summary.svg",
        "accepted",
        expect.stringContaining("text-success"),
        "/app/designs/checkout-summary",
      ],
      [
        "settings-billing.html",
        "agent drafting v1",
        expect.stringContaining("text-primary"),
        "/app/designs/settings-billing",
      ],
      [
        "empty-states.md",
        "accepted",
        expect.stringContaining("text-success"),
        "/app/designs/empty-states",
      ],
    ])
  })

  it("marks the open design as the current page", async () => {
    const { view } = await show({ currentSlug: "empty-states" })
    const current = view
      .getAllByRole("link")
      .filter((a) => a.getAttribute("aria-current") === "page")
    expect(current.map((a) => a.getAttribute("href"))).toEqual(["/app/designs/empty-states"])
  })

  it("always has a Request design button, also with no designs", async () => {
    const { view } = await show({ designs: [], currentSlug: null })
    expect(view.getByRole("button", { name: "Request design" })).toBeTruthy()
  })

  it("opens the form on a click: sends nothing, then one request with trimmed fields", async () => {
    const { view, user, onRequestDesign } = await show()
    await user.click(view.getByRole("button", { name: "Request design" }))
    expect(onRequestDesign).not.toHaveBeenCalled()
    await user.type(view.getByLabelText("Name"), "  Settings billing  ")
    // the slug follows the name until it is typed in
    expect((view.getByLabelText("Slug") as HTMLInputElement).value).toBe("settings-billing")
    await user.selectOptions(view.getByLabelText("File type"), "md")
    await user.type(view.getByLabelText("Brief"), "  The billing page.  ")
    await user.selectOptions(view.getByLabelText("Spec"), "onboarding-checklist")
    await user.click(view.getByRole("button", { name: "Send request" }))
    expect(onRequestDesign).toHaveBeenCalledTimes(1)
    expect(onRequestDesign).toHaveBeenCalledWith({
      name: "Settings billing",
      slug: "settings-billing",
      extension: "md",
      brief: "The billing page.",
      specSlug: "onboarding-checklist",
    })
  })

  it("leaves out an empty brief and an unpicked spec, and defaults to svg", async () => {
    const { view, user, onRequestDesign } = await show()
    await user.click(view.getByRole("button", { name: "Request design" }))
    await user.type(view.getByLabelText("Name"), "Pricing")
    await user.click(view.getByRole("button", { name: "Send request" }))
    expect(onRequestDesign).toHaveBeenCalledWith({
      name: "Pricing",
      slug: "pricing",
      extension: "svg",
    })
  })

  it("keeps a typed slug and refuses one hq would refuse", async () => {
    const { view, user, onRequestDesign } = await show()
    await user.click(view.getByRole("button", { name: "Request design" }))
    await user.type(view.getByLabelText("Name"), "Pricing")
    await user.clear(view.getByLabelText("Slug"))
    await user.type(view.getByLabelText("Slug"), "Not A Slug")
    expect((view.getByRole("button", { name: "Send request" }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    await user.clear(view.getByLabelText("Slug"))
    await user.type(view.getByLabelText("Slug"), "plans-page")
    await user.type(view.getByLabelText("Name"), " page")
    expect((view.getByLabelText("Slug") as HTMLInputElement).value).toBe("plans-page")
    await user.click(view.getByRole("button", { name: "Send request" }))
    expect(onRequestDesign).toHaveBeenCalledWith(expect.objectContaining({ slug: "plans-page" }))
  })

  it("sends nothing with an empty name", async () => {
    const { view, user, onRequestDesign } = await show()
    await user.click(view.getByRole("button", { name: "Request design" }))
    expect((view.getByRole("button", { name: "Send request" }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    await user.click(view.getByRole("button", { name: "Send request" }))
    expect(onRequestDesign).not.toHaveBeenCalled()
  })

  it("cancels the form without sending", async () => {
    const { view, user, onRequestDesign } = await show()
    await user.click(view.getByRole("button", { name: "Request design" }))
    await user.click(view.getByRole("button", { name: "Cancel" }))
    expect(view.queryByLabelText("Name")).toBeNull()
    expect(onRequestDesign).not.toHaveBeenCalled()
  })

  it("is disabled with its reason when no repository is known", async () => {
    const { view } = await show({ disabledReason: "No repository is set up yet." })
    const button = view.getByRole("button", { name: "Request design" }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(view.getByText("No repository is set up yet.")).toBeTruthy()
  })

  it("disables the form while a request is on its way", async () => {
    const { view, user } = await show({ pending: true })
    await user.click(view.getByRole("button", { name: "Request design" }))
    expect((view.getByRole("button", { name: "Send request" }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  it("omits the Spec field when there is no spec to link", async () => {
    const { view, user } = await show({ specOptions: [] })
    await user.click(view.getByRole("button", { name: "Request design" }))
    expect(view.queryByLabelText("Spec")).toBeNull()
  })

  it("has the form on its own for the empty screen, no inline style, 44 px controls", async () => {
    const onRequestDesign = vi.fn()
    const view = await renderInRouter(
      <RequestDesignForm
        specOptions={SPECS}
        pending={false}
        disabledReason={null}
        onRequestDesign={onRequestDesign}
        defaultOpen
      />,
    )
    expect(view.container.querySelector("[style]")).toBeNull()
    for (const c of view.container.querySelectorAll("a, button, input, select, textarea")) {
      expect(c.className, c.outerHTML).toContain("min-h-touch")
    }
    await expectNoA11yViolations(view.container.innerHTML)
  })

  it("passes the accessibility check when closed", async () => {
    const { view } = await show()
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })

  it("passes the accessibility check with the form open", async () => {
    const { view, user } = await show()
    await user.click(view.getByRole("button", { name: "Request design" }))
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})

describe("slugOf", () => {
  it("makes lower-case words joined by hyphens, at most 80 characters", () => {
    expect(slugOf("Settings billing")).toBe("settings-billing")
    expect(slugOf("  A  Weird -- Name!! ")).toBe("a-weird-name")
    expect(slugOf("***")).toBe("")
    expect(slugOf("x".repeat(200)).length).toBeLessThanOrEqual(80)
  })
})
