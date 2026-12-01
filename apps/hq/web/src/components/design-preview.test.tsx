// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { fireEvent, render, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { checklistSvg } from "../test/fixtures"
import {
  DesignPreview,
  githubCompareUrl,
  githubFileUrl,
  githubPullUrl,
  renderModeFor,
} from "./design-preview"

const PINS = [
  { number: 1, state: "resolved" as const, x: 90, y: 10 },
  { number: 3, state: "open" as const, x: 95, y: 70 },
]
const HOSTILE = '<h1>Notes</h1><img src=x onerror="alert(1)"><script>alert(2)</script>'

function show(overrides: Partial<Parameters<typeof DesignPreview>[0]> = {}) {
  const props = {
    mode: "image" as const,
    name: "Onboarding checklist",
    versionNumber: 3,
    content: checklistSvg(3),
    pins: PINS,
    draft: null,
    onPlace: vi.fn(),
    onPick: vi.fn(),
    fileUrl: "https://github.com/acme/web/blob/agent/design-x-v3/design/x.svg",
    pullRequestUrl: "https://github.com/acme/web/pull/214",
    ...overrides,
  }
  const view = render(<DesignPreview {...props} />)
  return { view, props }
}

describe("renderModeFor", () => {
  it("is the table of the plan", () => {
    expect(renderModeFor("svg", true, "image-text")).toBe("image")
    expect(renderModeFor("svg", true, "srcdoc")).toBe("image")
    expect(renderModeFor("md", true, "image-text")).toBe("text")
    expect(renderModeFor("html", true, "image-text")).toBe("text")
    expect(renderModeFor("html", true, "srcdoc")).toBe("srcdoc")
    expect(renderModeFor("svg", false, "image-text")).toBe("link-out")
    expect(renderModeFor("html", false, "srcdoc")).toBe("link-out")
    expect(renderModeFor("svg", true, "link-out")).toBe("link-out")
    expect(renderModeFor("md", true, "link-out")).toBe("link-out")
  })
})

describe("GitHub links", () => {
  it("builds the file, the pull request and the compare link from validated parts only", () => {
    expect(githubFileUrl("acme/web", "agent/design-x-v3", "design/x.svg")).toBe(
      "https://github.com/acme/web/blob/agent/design-x-v3/design/x.svg",
    )
    expect(githubPullUrl("acme/web", 214)).toBe("https://github.com/acme/web/pull/214")
    expect(githubCompareUrl("acme/web", "agent/design-x-v2", "agent/design-x-v3")).toBe(
      "https://github.com/acme/web/compare/agent/design-x-v2...agent/design-x-v3",
    )
  })

  it("is no link when a part is not what hq stores", () => {
    expect(githubFileUrl("acme", "agent/design-x-v3", "design/x.svg")).toBeNull()
    expect(githubFileUrl("acme/web", "agent/x?y=1", "design/x.svg")).toBeNull()
    expect(githubFileUrl("acme/web", "agent/../x", "design/x.svg")).toBeNull()
    expect(githubFileUrl("acme/web", "agent/design-x-v3", "../secrets.svg")).toBeNull()
    expect(githubFileUrl("acme/web", "agent/design-x-v3", "design/x.exe")).toBeNull()
    expect(githubPullUrl("acme/web", 0)).toBeNull()
    expect(githubPullUrl("acme/web", 1.5)).toBeNull()
    expect(githubPullUrl("evil.com/../web", 1)).toBeNull()
    expect(githubCompareUrl("acme/web", "a#b", "c")).toBeNull()
  })
})

describe("DesignPreview as an image (svg)", () => {
  it("shows the svg as an img with a data url, the name and version as alt, w-full h-auto, and no markup", () => {
    const { view } = show()
    const region = view.getByRole("region", { name: "Preview" })
    const img = within(region).getByRole("img", { name: "Onboarding checklist v3" })
    expect(img.tagName).toBe("IMG")
    expect(img.getAttribute("src")).toBe(
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent(checklistSvg(3))}`,
    )
    expect(img.className).toContain("w-full")
    expect(img.className).toContain("h-auto")
    // the svg is never put in the page as markup, and the page has no frame or script
    expect(region.querySelector("svg")).toBeNull()
    expect(view.container.querySelector("iframe, script, object, embed")).toBeNull()
  })

  it("keeps a script inside an svg inert: it is only part of the data url", () => {
    const evil = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    const { view } = show({ content: evil })
    expect(view.container.querySelector("script")).toBeNull()
    expect(view.getByRole("img", { name: /Onboarding checklist/ }).getAttribute("src")).toContain(
      encodeURIComponent("<script>"),
    )
  })

  it("overlays the pins at their anchors and reports a picked pin", () => {
    const { view, props } = show()
    const pin = view.getByRole("button", { name: "Comment 3, open" })
    expect(pin.className).toContain("left-[95%]")
    expect(pin.className).toContain("top-[70%]")
    fireEvent.click(pin)
    expect(props.onPick).toHaveBeenCalledWith(3)
    expect(props.onPlace).not.toHaveBeenCalled()
  })

  it("says why Enter and Space place no pin: the button is described by that text", () => {
    const { view } = show()
    const place = view.getByRole("button", { name: "Place a pin" })
    const ids = (place.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean)
    expect(ids).toHaveLength(1)
    const help = view.container.querySelector(`[id="${ids[0]}"]`)
    expect(help?.textContent).toMatch(/click|tap/i)
    expect(help?.textContent).toMatch(/Enter|Space|keyboard/i)
    expect(help?.textContent).toMatch(/without a pin|no pin|unpinned/i)
  })

  it("keeps the pins out of the place-a-pin button (no button inside a button)", () => {
    const { view } = show()
    const place = view.getByRole("button", { name: "Place a pin" })
    expect(place.querySelector("button")).toBeNull()
    expect(place.querySelector("img")).not.toBeNull()
  })

  it("places a pin from the click position, snapped to 5 percent, and clamps it to the image", () => {
    const { view, props } = show()
    const place = view.getByRole("button", { name: "Place a pin" })
    vi.spyOn(place, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 50,
      width: 400,
      height: 440,
      right: 500,
      bottom: 490,
      x: 100,
      y: 50,
      toJSON: () => ({}),
    })
    fireEvent.click(place, { clientX: 480, clientY: 358, detail: 1 })
    expect(props.onPlace).toHaveBeenLastCalledWith({ x: 95, y: 70 })
    fireEvent.click(place, { clientX: 112, clientY: 52, detail: 1 })
    expect(props.onPlace).toHaveBeenLastCalledWith({ x: 5, y: 0 })
    fireEvent.click(place, { clientX: 900, clientY: 900, detail: 1 })
    expect(props.onPlace).toHaveBeenLastCalledWith({ x: 100, y: 100 })
    fireEvent.click(place, { clientX: 0, clientY: 0, detail: 1 })
    expect(props.onPlace).toHaveBeenLastCalledWith({ x: 0, y: 0 })
  })

  it("places no pin for a keyboard activation (a click with no pointer), even on an image with a size", () => {
    const { view, props } = show()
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
    fireEvent.click(place, { detail: 0 })
    expect(props.onPlace).not.toHaveBeenCalled()
    // the same click from a pointer does place one
    fireEvent.click(place, { clientX: 200, clientY: 220, detail: 1 })
    expect(props.onPlace).toHaveBeenCalledTimes(1)
  })

  it("draws the pin being placed, on the grid and not as a control", () => {
    const { view } = show({ draft: { x: 45, y: 25 } })
    const draft = view.getByTestId("draft-pin")
    expect(draft.className).toContain("left-[45%]")
    expect(draft.className).toContain("top-[25%]")
    expect(draft.getAttribute("aria-hidden")).toBe("true")
    expect(draft.tagName).not.toBe("BUTTON")
  })

  it("names the sha the preview shows when it is given a caption", () => {
    const { view } = show({ caption: "Preview is of c3c3c3c" })
    expect(
      within(view.getByRole("region", { name: "Preview" })).getByText("Preview is of c3c3c3c"),
    ).toBeTruthy()
  })
})

describe("DesignPreview as text (md and html)", () => {
  it("names the scrollable source as a labelled region, so the keyboard stop is not a bare tab stop", () => {
    const { view } = show({ mode: "text", content: "# Notes" })
    const region = view.getByRole("region", { name: "Source of Onboarding checklist v3" })
    expect(region.getAttribute("tabindex")).toBe("0")
    expect(region.querySelector("pre")?.textContent).toBe("# Notes")
  })

  it("shows the bytes in a pre, as source, with the file's markup literal and nothing active", () => {
    const { view } = show({ mode: "text", content: HOSTILE })
    const pre = view.container.querySelector("pre") as HTMLElement
    expect(pre.textContent).toBe(HOSTILE)
    expect(view.container.querySelector("img")).toBeNull()
    expect(view.container.querySelector("script, iframe, h1, [onerror]")).toBeNull()
    expect(view.getByText("Shown as source. Pins are available on svg designs.")).toBeTruthy()
  })

  it("draws no pin and offers no way to place one, whatever pins it is given", () => {
    const { view } = show({ mode: "text", content: "# Notes", draft: { x: 5, y: 5 } })
    expect(view.queryByRole("button", { name: /Comment \d/ })).toBeNull()
    expect(view.queryByRole("button", { name: "Place a pin" })).toBeNull()
    expect(view.queryByTestId("draft-pin")).toBeNull()
  })

  it("keeps a 200 000 character line inside its box", () => {
    const { view } = show({ mode: "text", content: "x".repeat(200_000) })
    const pre = view.container.querySelector("pre") as HTMLElement
    expect(pre.className).toContain("whitespace-pre-wrap")
    expect(pre.className).toContain("wrap-anywhere")
    // the scroll box is the labelled region around the <pre>
    const box = pre.parentElement as HTMLElement
    expect(box.getAttribute("aria-label")).toMatch(/^Source of /)
    expect(box.className).toContain("max-h-")
    expect(box.className).toContain("overflow-auto")
  })

  it("shows the md as source too, and never renders the markdown", () => {
    const { view } = show({ mode: "text", content: "# Title\n\n[a link](https://example.com)" })
    expect(view.container.querySelector("h1, a")).toBeNull()
  })

  it("treats a srcdoc record as text: this build has no frame", () => {
    const { view } = show({ mode: "srcdoc", content: HOSTILE })
    expect(view.container.querySelector("iframe")).toBeNull()
    expect((view.container.querySelector("pre") as HTMLElement).textContent).toBe(HOSTILE)
  })
})

describe("DesignPreview as a link-out", () => {
  it("says the preview is not available and links to the file and the pull request on GitHub", () => {
    const { view } = show({ mode: "link-out", content: null })
    expect(view.getByText("Preview not available here. Open the file on GitHub.")).toBeTruthy()
    expect(view.getByRole("link", { name: "Open the file on GitHub" }).getAttribute("href")).toBe(
      "https://github.com/acme/web/blob/agent/design-x-v3/design/x.svg",
    )
    expect(
      view.getByRole("link", { name: "Open the pull request on GitHub" }).getAttribute("href"),
    ).toBe("https://github.com/acme/web/pull/214")
    expect(view.container.querySelector("img, pre, iframe")).toBeNull()
  })

  it("shows a link only for a url it was given", () => {
    const { view } = show({ mode: "link-out", content: null, fileUrl: null, pullRequestUrl: null })
    expect(view.getByText("Preview not available here. Open the file on GitHub.")).toBeTruthy()
    expect(view.queryAllByRole("link")).toHaveLength(0)
  })
})

describe("DesignPreview accessibility", () => {
  it("has no inline style and no accessibility violations in any mode", async () => {
    for (const overrides of [
      {},
      { draft: { x: 10, y: 10 } },
      { mode: "text" as const, content: HOSTILE },
      { mode: "link-out" as const, content: null },
    ]) {
      const { view } = show(overrides)
      expect(view.container.querySelector("[style]")).toBeNull()
      await expectNoA11yViolations(view.container.innerHTML)
      view.unmount()
    }
  })

  it("makes every control 44 px", () => {
    const { view } = show()
    for (const control of view.container.querySelectorAll("a, button")) {
      expect(control.className, control.outerHTML).toContain("min-h-touch")
    }
  })
})
