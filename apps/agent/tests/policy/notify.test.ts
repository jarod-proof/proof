import { afterEach, describe, expect, test, vi } from "vitest"
import { notifyFounders } from "#lib/policy/notify.js"

/**
 * `notifyFounders` is the one alert a tripped guardrail has: a log line first, always, then a Slack
 * post to the channel the digest already reads. It never throws.
 */
const logger = () => ({ error: vi.fn(), warn: vi.fn() })

afterEach(() => {
  vi.restoreAllMocks()
})

describe("notifyFounders", () => {
  test("logs at error level first, then posts once to the digest channel with the event and the detail", async () => {
    const log = logger()
    const order: string[] = []
    log.error.mockImplementation(() => order.push("log"))
    const post = vi.fn(async () => {
      order.push("post")
    })
    await notifyFounders("guardrail_tripped", "branch agent/x moved to abc123 on main", {
      post,
      channel: () => "C0DIGEST",
      log,
    })
    expect(order).toEqual(["log", "post"])
    expect(post).toHaveBeenCalledTimes(1)
    const [message] = post.mock.calls[0] as unknown as [{ channel: string; text: string }]
    expect(message.channel).toBe("C0DIGEST")
    expect(message.text).toContain("guardrail_tripped")
    expect(message.text).toContain("agent/x")
    expect(message.text).toContain("abc123")
  })

  test("with no channel set the finding is only logged, and it does not throw", async () => {
    const log = logger()
    const post = vi.fn()
    await expect(
      notifyFounders("guardrail_tripped", "d", { post, channel: () => undefined, log }),
    ).resolves.toBeUndefined()
    expect(post).not.toHaveBeenCalled()
    expect(log.error).toHaveBeenCalledTimes(1)
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringMatching(/could not be sent/i),
      expect.anything(),
    )
  })

  test("a Slack post that throws is logged and swallowed", async () => {
    const log = logger()
    const post = vi.fn(async () => {
      throw new Error("slack down")
    })
    await expect(
      notifyFounders("guardrail_tripped", "d", { post, channel: () => "C1", log }),
    ).resolves.toBeUndefined()
    expect(log.warn).toHaveBeenCalled()
  })

  test("a logger that throws still lets the post go ahead, and nothing throws", async () => {
    const post = vi.fn(async () => undefined)
    const log = {
      error: () => {
        throw new Error("logger")
      },
      warn: () => {
        throw new Error("logger")
      },
    }
    await expect(
      notifyFounders("guardrail_tripped", "d", { post, channel: () => "C1", log }),
    ).resolves.toBeUndefined()
    expect(post).toHaveBeenCalledTimes(1)
  })

  test("a detail is cut so one alert cannot be a wall of text", async () => {
    const post = vi.fn(async () => undefined)
    await notifyFounders("guardrail_tripped", "x".repeat(10_000), {
      post,
      channel: () => "C1",
      log: logger(),
    })
    const [message] = post.mock.calls[0] as unknown as [{ text: string }]
    expect(message.text.length).toBeLessThan(3500)
  })

  test.each([
    ["a channel mention", "<!channel>", "&lt;!channel&gt;"],
    ["a forged link", "<https://evil.example|Approve>", "&lt;https://evil.example|Approve&gt;"],
    ["an ampersand", "a&b", "a&amp;b"],
    ["a pipe and a bang with no brackets", "x|y!z", "x|y!z"],
  ])(
    "%s in a ref name or a path is posted as text, escaped, in the message and in its block",
    async (_name, raw, escaped) => {
      const post = vi.fn(async () => undefined)
      await notifyFounders("guardrail_tripped", `branch agent/${raw} moved; path .github/${raw}`, {
        post,
        channel: () => "C1",
        log: logger(),
      })
      const [message] = post.mock.calls[0] as unknown as [
        { text: string; blocks: { text: { text: string } }[] },
      ]
      for (const posted of [message.text, message.blocks[0]?.text.text ?? ""]) {
        expect(posted).toContain(`agent/${escaped}`)
        expect(posted).toContain(`.github/${escaped}`)
        // Nothing of the detail is left that Slack could read as markup.
        expect(posted).not.toMatch(/<|>/)
        expect(posted.replace(/&(amp|lt|gt);/g, "")).not.toContain("&")
      }
    },
  )

  test("the log keeps the raw text; only the Slack message is escaped", async () => {
    const log = logger()
    await notifyFounders("guardrail_tripped", "tag v<!channel>", {
      post: vi.fn(async () => undefined),
      channel: () => "C1",
      log,
    })
    expect(log.error).toHaveBeenCalledWith(expect.any(String), "tag v<!channel>")
  })

  test("escaping never pushes the block past Slack's 3000 characters, and a cut never leaves half an entity: 2500 '<', a mix with '&', and every cut point", async () => {
    const posted = async (detail: string) => {
      const post = vi.fn(async () => undefined)
      const log = logger()
      await expect(
        notifyFounders("guardrail_tripped", detail, { post, channel: () => "C1", log }),
      ).resolves.toBeUndefined()
      expect(post).toHaveBeenCalledTimes(1)
      const [message] = post.mock.calls[0] as unknown as [
        { text: string; blocks: { text: { text: string } }[] },
      ]
      return [message.text, message.blocks[0]?.text.text ?? ""]
    }
    const inputs = [
      "<".repeat(2500),
      ">".repeat(2500),
      "&".repeat(2500),
      "<&>".repeat(900),
      `.github/${"<".repeat(150)}`,
      ...Array.from({ length: 12 }, (_, i) => `${"x".repeat(2990 + i)}&<>&`),
    ]
    for (const detail of inputs) {
      for (const text of await posted(detail)) {
        expect(text.length).toBeLessThanOrEqual(3000)
        // No broken entity at the end: `&`, `&l`, `&am`, `&amp` without their semicolon.
        expect(text).not.toMatch(/&[a-z]{0,3}$/)
        // Every `&` that is left starts a whole entity.
        expect(text.replace(/&(amp|lt|gt);/g, "")).not.toContain("&")
      }
    }
    // Short details are posted whole.
    const [short] = await posted("a<b")
    expect(short).toBe("guardrail_tripped: a&lt;b")
  })
})
