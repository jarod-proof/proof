import { vi } from "vitest"

/**
 * An hq on the wire that says yes to "may agents start?" (`check_attempt_start`) and records the
 * signals and pull requests the hooks send, for the suites that are about something else than the
 * policy gate: a dispatching hook asks hq first and fails closed, so a test that expects a dispatch
 * needs an hq that allows it (the gate itself is `tests/github/hooks-policy.test.ts`). Anything else
 * the code under test sends goes to `otherwise`.
 */
export const ALLOWS_START = { allowed: true, reason: null, message: null, attemptLimit: null }

const json = (body: unknown) => new Response(JSON.stringify(body))

export function hqAllowsStarts(otherwise: (url: string) => unknown = () => undefined): void {
  vi.stubEnv("HQ_BASE_URL", "http://hq.test")
  vi.stubEnv("HQ_AGENT_API_KEY", "test-key")
  vi.stubGlobal("fetch", async (input: string) => {
    const path = new URL(input).pathname
    if (path === "/v1/autonomy/attempt-checks") return json(ALLOWS_START)
    if (path === "/v1/signals") {
      return json({ signalId: "s", itemId: "i", displayId: "FAC-1", outcome: "created" })
    }
    if (path === "/v1/pull-requests") return json({ matched: false, itemId: null, state: null })
    return otherwise(input)
  })
}
