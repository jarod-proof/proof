// @vitest-environment jsdom
import { expectNoA11yViolations } from "@proof/ui/a11y"
import { render, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { commentFixture, designsFixture } from "../test/fixtures"
import { type CommentInput, CommentsPanel } from "./comments-panel"

const checklist = designsFixture()[0]
const COMMENTS = checklist?.comments ?? []

function show(overrides: Partial<Parameters<typeof CommentsPanel>[0]> = {}) {
  const onComment = vi.fn<(input: CommentInput) => void>()
  const props = {
    comments: COMMENTS,
    counts: { resolved: 4, open: 1 },
    mode: "image" as const,
    canComment: true,
    draft: null,
    active: null,
    pending: null,
    onClearPin: vi.fn(),
    onComment,
    onResolve: vi.fn(),
    ...overrides,
  }
  const view = render(<CommentsPanel {...props} />)
  return { view, props, onComment, user: userEvent.setup() }
}

const thread = (view: ReturnType<typeof render>, n: number) =>
  view.getByRole("listitem", { name: `Comment ${n}` })

describe("CommentsPanel threads", () => {
  it("reads '4 resolved · 1 open' under a Comments heading", () => {
    const { view } = show()
    const aside = view.getByRole("complementary", { name: "Comments" })
    expect(within(aside).getByRole("heading", { name: "Comments" })).toBeTruthy()
    expect(within(aside).getByText("4 resolved · 1 open")).toBeTruthy()
  })

  it("shows the five threads with the mock's texts, the agent's replies and their statuses", () => {
    const { view } = show()
    const rows = [1, 2, 3, 4, 5].map((n) => {
      const li = thread(view, n)
      return [
        within(li).getByTestId("comment-body").textContent,
        within(li).getByTestId("reply-body").textContent,
        within(li).getByTestId("comment-status").textContent,
      ]
    })
    expect(rows).toEqual([
      [
        "The title is too long. Can it fit on one line at this width?",
        'Shortened to "Finish setup". Fixed in v3.',
        "Resolved in v3",
      ],
      [
        "Progress should be a bar, not only text.",
        "Added a 4 px bar and kept the count beside it. Fixed in v3.",
        "Resolved in v3",
      ],
      [
        'Why do "Set autonomy level" and "Run your first fix" look like every other row?',
        'They matter most, so v3 gives them a stronger border and weight. Should they also move above "Invite a teammate"?',
        "Waiting for you",
      ],
      [
        "The button should say what happens next.",
        'It now names the next step, "Invite a teammate". Fixed in v3.',
        "Resolved in v3",
      ],
      [
        "Checkbox contrast is too low.",
        "Raised the checkbox border to 4.5:1 against the row. Fixed in v3.",
        "Resolved in v3",
      ],
    ])
    // the agent's reply is labelled "agent", indented under its comment
    expect(within(thread(view, 1)).getByText("agent")).toBeTruthy()
  })

  it("numbers each thread with its pin and colours it by state", () => {
    const { view } = show()
    expect(within(thread(view, 3)).getByTestId("comment-pin").className).toContain("bg-solar")
    expect(within(thread(view, 1)).getByTestId("comment-pin").className).toContain("bg-success")
    expect(within(thread(view, 3)).getByTestId("comment-pin").textContent).toBe("3")
  })

  it("reads an open comment 'Open' and a resolved one without a version 'Resolved'", () => {
    const { view } = show({
      comments: [
        commentFixture({ state: "open", resolvedInVersion: null, replies: [] }),
        commentFixture({
          id: "c2",
          number: 2,
          state: "resolved",
          resolvedInVersion: null,
          replies: [],
        }),
      ],
    })
    expect(within(thread(view, 1)).getByTestId("comment-status").textContent).toBe("Open")
    expect(within(thread(view, 2)).getByTestId("comment-status").textContent).toBe("Resolved")
  })

  it("offers Resolve on a comment that is not resolved and Reopen on one that is, one call each", async () => {
    const { view, props, user } = show()
    expect(view.queryByRole("button", { name: "Resolve comment 1" })).toBeNull()
    await user.click(view.getByRole("button", { name: "Reopen comment 1" }))
    expect(props.onResolve).toHaveBeenCalledTimes(1)
    expect(props.onResolve).toHaveBeenCalledWith(COMMENTS[0]?.id, false)
    await user.click(view.getByRole("button", { name: "Resolve comment 3" }))
    expect(props.onResolve).toHaveBeenCalledTimes(2)
    expect(props.onResolve).toHaveBeenLastCalledWith(COMMENTS[2]?.id, true)
  })

  it("shows a reply box only under a thread that waits for the founder", async () => {
    const { view, props, user } = show()
    expect(view.getAllByRole("textbox", { name: /^Reply to comment/ })).toHaveLength(1)
    const box = within(thread(view, 3)).getByRole("textbox", { name: "Reply to comment 3" })
    await user.type(box, "  Yes, move them up.  ")
    await user.click(within(thread(view, 3)).getByRole("button", { name: "Send reply" }))
    expect(props.onComment).toHaveBeenCalledTimes(1)
    expect(props.onComment).toHaveBeenCalledWith({
      body: "Yes, move them up.",
      replyToCommentId: COMMENTS[2]?.id,
    })
  })

  it("sends no reply for an empty one", async () => {
    const { view, props, user } = show()
    const send = within(thread(view, 3)).getByRole("button", { name: "Send reply" })
    await user.click(send)
    await user.type(within(thread(view, 3)).getByRole("textbox"), "   ")
    await user.click(send)
    expect(props.onComment).not.toHaveBeenCalled()
  })

  it("keeps a 100 000 character comment inside its card and leaves Send in place", () => {
    const long = "word ".repeat(20_000)
    const { view } = show({ comments: [commentFixture({ body: long, replies: [] })] })
    const body = within(thread(view, 1)).getByTestId("comment-body")
    expect(body.textContent).toBe(long)
    expect(body.className).toContain("wrap-anywhere")
    expect(thread(view, 1).className).toContain("min-w-0")
    const send = view.getByRole("button", { name: "Send" })
    expect(send).toBeTruthy()
    expect((send as HTMLButtonElement).disabled).toBe(true)
  })

  it("shows a comment or a reply of markup as text", () => {
    const hostile = '<img src=x onerror="alert(1)"> [x](javascript:alert(1))'
    const { view } = show({
      comments: [
        commentFixture({
          body: hostile,
          state: "waiting_for_you",
          resolvedInVersion: null,
          replies: [
            {
              id: "r1",
              body: hostile,
              author: "agent",
              inVersion: null,
              asksFounder: true,
              createdAt: "2026-11-17T09:00:00.000Z",
            },
          ],
        }),
      ],
    })
    expect(within(thread(view, 1)).getByTestId("comment-body").textContent).toBe(hostile)
    expect(within(thread(view, 1)).getByTestId("reply-body").textContent).toBe(hostile)
    expect(view.container.querySelector("img, a, [onerror]")).toBeNull()
  })

  it("lists the anchor of a pin in the thread when the preview cannot draw pins", () => {
    const text = show({ mode: "text" })
    expect(within(thread(text.view, 3)).getByText("Pinned at 95%, 70%")).toBeTruthy()
    text.view.unmount()
    const image = show({ mode: "image" })
    expect(within(thread(image.view, 3)).queryByText(/Pinned at/)).toBeNull()
  })

  it("marks the thread of the pin that was picked", () => {
    const { view } = show({ active: 3 })
    expect(thread(view, 3).getAttribute("aria-current")).toBe("true")
    expect(thread(view, 1).getAttribute("aria-current")).toBeNull()
  })

  it("shows an empty line with no comments", () => {
    const { view } = show({ comments: [], counts: { open: 0, resolved: 0 } })
    expect(view.getByText("0 resolved · 0 open")).toBeTruthy()
    expect(view.getByText("No comments yet.")).toBeTruthy()
  })
})

describe("CommentsPanel composer", () => {
  it("sends one comment with its text trimmed at the edges and the pin that was placed", async () => {
    const { view, props, user } = show({ draft: { x: 45, y: 25 } })
    await user.type(
      view.getByRole("textbox", { name: "Comment or ask the design agent" }),
      "  Make it bigger,   please  ",
    )
    await user.click(view.getByRole("button", { name: "Send" }))
    expect(props.onComment).toHaveBeenCalledTimes(1)
    expect(props.onComment).toHaveBeenCalledWith({
      body: "Make it bigger,   please",
      anchor: { x: 45, y: 25 },
    })
  })

  it("sends a comment with no anchor when no pin was placed", async () => {
    const { view, onComment, user } = show()
    await user.type(view.getByRole("textbox", { name: "Comment or ask the design agent" }), "Hi")
    await user.click(view.getByRole("button", { name: "Send" }))
    expect(onComment.mock.calls[0]?.[0]).toEqual({ body: "Hi" })
  })

  it("sends nothing for an empty or blank comment", async () => {
    const { view, props, user } = show()
    const send = view.getByRole("button", { name: "Send" }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    await user.type(view.getByRole("textbox", { name: "Comment or ask the design agent" }), "  \n ")
    await user.click(send)
    await user.keyboard("{Enter}")
    expect(props.onComment).not.toHaveBeenCalled()
  })

  it("sends on Enter in the field, once", async () => {
    const { view, props, user } = show()
    await user.type(
      view.getByRole("textbox", { name: "Comment or ask the design agent" }),
      "Looks good{Enter}",
    )
    expect(props.onComment).toHaveBeenCalledTimes(1)
  })

  it("says where the pin is and lets it be removed", async () => {
    const { view, props, user } = show({ draft: { x: 45, y: 25 } })
    expect(view.getByText("Pin placed at 45%, 25%")).toBeTruthy()
    await user.click(view.getByRole("button", { name: "Remove pin" }))
    expect(props.onClearPin).toHaveBeenCalledTimes(1)
  })

  it("is off with its reason while the design has no version to comment on", () => {
    const { view } = show({ canComment: false, comments: [], counts: { open: 0, resolved: 0 } })
    expect(
      (view.getByRole("textbox", { name: "Comment or ask the design agent" }) as HTMLInputElement)
        .disabled,
    ).toBe(true)
    expect(view.getByText("Comments open when the agent records v1.")).toBeTruthy()
  })

  it("disables every button while a write is on its way", () => {
    const { view } = show({ pending: "comment", draft: { x: 5, y: 5 } })
    for (const b of view.getAllByRole("button"))
      expect((b as HTMLButtonElement).disabled).toBe(true)
  })

  it("is made of 44 px controls with no inline style and no accessibility violation", async () => {
    const { view } = show({ draft: { x: 5, y: 5 } })
    for (const c of view.container.querySelectorAll("button, input, textarea")) {
      expect(c.className, c.outerHTML).toContain("min-h-touch")
    }
    expect(view.container.querySelector("[style]")).toBeNull()
    await expectNoA11yViolations(view.container.innerHTML)
  })
})
