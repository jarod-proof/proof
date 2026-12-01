// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render, within } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { designVersionFixture } from "../test/fixtures"
import { DesignDiff } from "./design-diff"

const version = (n: number, content: string | null) =>
  designVersionFixture({
    number: n,
    branch: `agent/design-x-v${n}`,
    content,
    hasContent: content !== null,
  })

const kinds = (view: ReturnType<typeof render>) =>
  [...view.container.querySelectorAll("li[data-kind]")].map((li) => [
    li.getAttribute("data-kind"),
    li.querySelector("[data-line]")?.textContent,
  ])

describe("DesignDiff", () => {
  it("shows added, removed and unchanged lines as plain text, under 'v2 to v3'", () => {
    const view = render(
      <DesignDiff
        from={version(2, "one\ntwo\nthree")}
        to={version(3, "one\nTWO\nthree\nfour")}
        repo="acme/web"
      />,
    )
    expect(view.getByRole("region", { name: "Comparison v2 to v3" })).toBeTruthy()
    expect(kinds(view)).toEqual([
      ["same", "one"],
      ["del", "two"],
      ["add", "TWO"],
      ["same", "three"],
      ["add", "four"],
    ])
  })

  it("says so when the two files are the same", () => {
    const view = render(
      <DesignDiff from={version(2, "a\nb")} to={version(3, "a\nb")} repo="acme/web" />,
    )
    expect(view.getByText("v2 and v3 are the same file.")).toBeTruthy()
  })

  it("shows a line of markup as text, never as markup", () => {
    const hostile = '<img src=x onerror="alert(1)">'
    const view = render(
      <DesignDiff from={version(2, "ok")} to={version(3, `ok\n${hostile}`)} repo="acme/web" />,
    )
    expect(kinds(view)).toContainEqual(["add", hostile])
    expect(view.container.querySelector("img, script, [onerror]")).toBeNull()
  })

  it("keeps a very long line inside its box", () => {
    const view = render(
      <DesignDiff from={version(2, "a")} to={version(3, "x".repeat(100_000))} repo="acme/web" />,
    )
    const list = view.container.querySelector("ol") as HTMLElement
    expect(list.className).toContain("overflow-auto")
    expect(list.className).toContain("max-h-")
    expect((list.querySelector("[data-line]") as HTMLElement).className).toContain("wrap-anywhere")
  })

  it("links to the GitHub compare view when either file is not stored here", () => {
    for (const [from, to] of [
      [version(2, null), version(3, "x")],
      [version(2, "x"), version(3, null)],
      [version(2, null), version(3, null)],
    ] as const) {
      const view = render(<DesignDiff from={from} to={to} repo="acme/web" />)
      const link = view.getByRole("link", { name: "Compare v2 and v3 on GitHub" })
      expect(link.getAttribute("href")).toBe(
        "https://github.com/acme/web/compare/agent/design-x-v2...agent/design-x-v3",
      )
      expect(view.container.querySelector("li")).toBeNull()
      view.unmount()
    }
  })

  it("has no link when the branches are not ones hq stores", () => {
    const view = render(
      <DesignDiff
        from={{ ...version(2, null), branch: "x?y" }}
        to={version(3, null)}
        repo="acme/web"
      />,
    )
    expect(view.queryByRole("link")).toBeNull()
    expect(within(view.container).getByText(/not stored here/i)).toBeTruthy()
  })

  it("has no inline style and no accessibility violations", async () => {
    const view = render(<DesignDiff from={version(2, "a")} to={version(3, "b")} repo="acme/web" />)
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
    const linked = render(
      <DesignDiff from={version(2, null)} to={version(3, null)} repo="acme/web" />,
    )
    for (const a of linked.container.querySelectorAll("a"))
      expect(a.className).toContain("min-h-touch")
    await expectNoA11yViolations(linked.container.innerHTML)
  })
})
