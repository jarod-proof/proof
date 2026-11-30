import { describe, expect, it } from "vitest"

import { ago, whenText } from "./relative-time"

const NOW = "2026-11-29T12:00:00.000Z"
const before = (ms: number) => new Date(Date.parse(NOW) - ms).toISOString()

describe("relative time, the one helper of the app", () => {
  it("reads just now, minutes, hours and days against hq's own clock", () => {
    expect(ago(before(0), NOW)).toBe("just now")
    expect(ago(before(59_999), NOW)).toBe("just now")
    expect(ago(before(60_000), NOW)).toBe("1m ago")
    expect(ago(before(59 * 60_000), NOW)).toBe("59m ago")
    expect(ago(before(60 * 60_000), NOW)).toBe("1h ago")
    expect(ago(before(23 * 3_600_000), NOW)).toBe("23h ago")
    expect(ago(before(24 * 3_600_000), NOW)).toBe("1d ago")
    expect(ago(before(9 * 86_400_000), NOW)).toBe("9d ago")
  })

  it("never reads a time from the future as negative", () => {
    expect(ago("2026-11-29T13:00:00.000Z", NOW)).toBe("just now")
  })

  it("whenText names the time itself, in UTC, when there is no clock", () => {
    expect(whenText("2026-11-29T08:05:30.000Z", null)).toBe("2026-11-29 08:05 UTC")
    expect(whenText("2026-11-29T08:05:30.000Z", undefined)).toBe("2026-11-29 08:05 UTC")
    expect(whenText(before(5 * 60_000), NOW)).toBe("5m ago")
  })

  it("is the only copy: the three components import it and keep no helper of their own", async () => {
    const { readFileSync } = await import("node:fs")
    for (const file of [
      "components/pause-control.tsx",
      "components/runner-card.tsx",
      "pages/runner-page.tsx",
    ]) {
      const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8")
      expect(source, file).toMatch(/from "\.\.\/lib\/relative-time"/)
      expect(source, file).not.toMatch(/const MINUTE\b/)
      expect(source, file).not.toMatch(/function ago\b/)
    }
  })
})
