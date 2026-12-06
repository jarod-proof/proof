// @vitest-environment jsdom
import { describe, expect, it } from "vitest"

import { createFakeHq, fakeViolations } from "../test/fake-hq"
import { sdlcFixture } from "../test/fixtures"
import { createHqClient } from "./client"
import { HqError } from "./errors"
import { hqKeys } from "./query-keys"
import { sdlcViewSchema } from "./schemas"

describe("the SDLC method of the hq client", () => {
  it("getSdlc sends one GET /v1/sdlc?range=... and parses hq's shape", async () => {
    const hq = createFakeHq()
    const client = createHqClient({ fetch: hq.fetch })
    const view = await client.getSdlc({ range: "30d" })
    expect(hq.sent.map((s) => [s.method, s.path, s.search])).toEqual([
      ["GET", "/v1/sdlc", "?range=30d"],
    ])
    expect(view).toEqual(sdlcFixture("30d"))
    expect(sdlcViewSchema.safeParse(view).success).toBe(true)
  })

  it('the keys sit under ["sdlc"] and differ by range', () => {
    expect(hqKeys.sdlc("7d")).toEqual(["sdlc", "7d"])
    expect(hqKeys.sdlc("24h")).not.toEqual(hqKeys.sdlc("30d"))
  })

  it("a reply with a tile state hq never sends is a server error, not a screen", async () => {
    const bad = { ...sdlcFixture("7d"), range: "1y" }
    const client = createHqClient({
      fetch: (async () =>
        new Response(JSON.stringify(bad), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    })
    const error = await client.getSdlc({ range: "7d" }).then(
      () => null,
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(HqError)
    expect((error as HqError).kind).toBe("server")
  })

  it("the fake refuses a range that is not one, a fixture hq would not send, as hq does", async () => {
    const hq = createFakeHq()
    const res = await hq.fetch("http://localhost:3100/v1/sdlc?range=1y")
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("BAD_REQUEST")
    const missing = await hq.fetch("http://localhost:3100/v1/sdlc")
    expect(missing.status).toBe(400)
    const broken = createFakeHq()
    broken.state.sdlc["7d"] = { ...sdlcFixture("7d"), extra: 1 } as never
    await broken.fetch("http://localhost:3100/v1/sdlc?range=7d").catch(() => undefined)
    expect(fakeViolations.length).toBeGreaterThan(0)
    fakeViolations.length = 0
  })
})
