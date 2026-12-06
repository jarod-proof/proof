import { createHash, createHmac } from "node:crypto"
import { mkdirSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Browser, Cookie } from "@e2e-dev/web"
import type { App, Locator, Screen } from "e2e"
import { expect } from "e2e"

import { pauseVerdict } from "../../apps/hq/scripts/e2e-pause.mjs"
import { uniqueId } from "../support/unique"
import { workRepoOf } from "./work-repo"

// Shared by the acceptance journeys (e2e/acceptance/*.e2e.ts): the Phase 1 completion check of a
// deployed org, run by hand against the org's real hq. Not a test file. Every value comes from the
// environment (`op run --env-file <vault env file> -- ...`); nothing here is a host or a secret.
// It reads process.env directly: the org's baseline excludes e2e/acceptance/** from the rule that
// sends env reads through @<org>/env, because this is test code and never runs with the app's env.
//
// THE SAFE RUN COMMAND, from the org's checkout (the journeys spend, grant and open pull requests
// on the real org, so never `pnpm e2e`, and never two targets):
//
//   FACTORY_ACCEPTANCE=1 HQ_BASE_URL=https://<hq host> E2E_BASE_URL=https://<hq host> \
//   ACCEPTANCE_GITHUB_REPO=<owner>/<repo> \
//   op run --env-file <the vault env file> -- \
//     pnpm exec e2e run --config e2e.dist.config.ts --target desktop --workers 1 e2e/acceptance
//
// `e2e.dist.config.ts` is the config that opens an already running app at E2E_BASE_URL, which must
// be the same URL as HQ_BASE_URL (the proposals journey drives hq's /admin pages in a browser).
// It declares two targets (desktop, phone): `--target desktop` keeps it to one. A journey run twice
// in one run (two targets, or a retry) is refused by `claimRun` below, before it writes anything.
//
// SIGN-INS. hq limits sign-ins to 5 per minute and counts the ones that succeed too (HTTP 429
// with `x-retry-after`). One run of the twenty journeys makes these, in any order:
//   founderClient()                       1  memoised for the worker (see there): brain, proposals,
//                                            slack, spend, app-approvals, app-digest, app-runner,
//                                            the three work journeys, the three autonomy and
//                                            readiness journeys, the two intent and design
//                                            journeys and the three tuning journeys all share it
//   app-shell (the app's sign-in form)    2  one wrong password, one right
//   proposals (browser, /admin/login)     1
//   app-approvals, app-digest, app-runner,
//   work-pipeline, work-decisions,
//   work-reopen, autonomy-policy,
//   autonomy-pause, readiness, intent-goal-items,
//   design-comment-accept,
//   tuning-sdlc-metrics,
//   tuning-guardrail-revert,
//   tuning-widening-needs-founder         0  each starts from the founder's session cookie in the
//                                            browser (openAppAsFounder), which founderClient holds
//   review                                0
// That is 4, under the limit of 5, so a run does not have to wait (the eleven journeys of Phases 4,
// 5, 6 and 7 add none: they run as the agent's key, which signs nothing in, and as that one founder
// session). Two runs less than a minute apart add up. If a browser did not accept the injected
// cookie, openAppAsFounder falls back to signInThroughApp in each of the fourteen app journeys: up to
// 42 more submits (14 journeys, 3 tries each), usually 14, and the run is then slower. signInFounder and
// signInThroughApp wait out a 429 for the time hq names; the proposals journey's /admin/login
// sign-in (Phase 1, unchanged) does NOT, so a run that exceeds the limit can still fail there, and
// which journey meets the 429 first is the runner's order, not fixed. The fourteen app journeys never
// sign out: their cookie is the session founderClient keeps; only app-shell (which signs in for
// itself) signs out.
//
// WHAT THE PHASE 5 JOURNEYS SPEND, on a real org (rows in hq can never be deleted):
//   attempts   hq counts every attempt of any kind and status against the policy's attempts per UTC
//              day (40 by default): autonomy-pause makes 2 (fakeAgent's investigation and fix),
//              autonomy-policy and readiness make none. The work journeys make 2, 3 and 2.
//   readiness  hq keeps results for at most 5 repos, and a repo's results stay for good (no row of
//              hq can be deleted): the readiness journey records ONE fixed repo, READINESS_REPO, so
//              the first run on a database takes one of the five slots for ever and every later run
//              reuses it (results are append-only, the newest win). It counts the repos first and
//              fails, saying so, when its repo is new and the five are taken (it never lowers the
//              cap). Each run attests one check no earlier run attested (an attestation lasts 30
//              days and a probe result cannot undo it): four runs in 30 days, see
//              READINESS_ATTEST_ORDER (the two undo checks are never attested by a script).
//   policy     autonomy-policy saves two versions (its change and the restoring one); it restores
//              only its own change (the version it saved, never a co-founder's), and the other
//              journeys save no policy. Every journey ends with agents running.
//   spacing    wait at least 60 seconds between two runs (hq allows 5 sign-ins a minute, one per
//              run) and count the org's attempts for the UTC day first: no operation of hq reports
//              the day's count, hq refuses a start past the cap, and the suite makes 10.
//   pause      autonomy-pause pauses all agents for a few seconds with a note that carries the run's
//              tag, and lifts only a pause with that note (see endAutonomy); any other pause is a
//              founder's, is never lifted, and is reported.
//
// WHAT THE PHASE 6 JOURNEYS SPEND, on a real org (goals, specs and designs have no delete in hq):
//   sign-ins   none of their own; attempts none (no attempt is started: the items they make wait in
//              triage and are stopped, and no fake records one). The suite stays at 4 sign-ins and
//              10 attempts, of 40 a day.
//   rows       intent-goal-items leaves a goal, a spec (two versions: the founder's and the one the
//              approved proposal wrote), one refinement request (drafted), one approved proposal and
//              six work items on a synthetic repository, all stopped. design-comment-accept leaves
//              one design (svg, two versions, one comment answered) accepted at its final head on a
//              synthetic repository that exists nowhere: nothing merges, there is no merge
//              operation. Both are named acceptance-<tag>. A run that fails before its ending can
//              leave a spec's refinement requested or a design drafting or in review: the ending
//              names it (endIntent, endDesign).
//   repository the design's repository is the one the journey names when it requests the design
//              (the app's form has no repository field and sends the board's first one, which a
//              journey cannot control), and the fake designer refuses to write unless it begins
//              with acceptance/.
//
// WHAT THE PHASE 7 JOURNEYS SPEND AND CHANGE:
//   attempts   tuning-sdlc-metrics makes 5 (two items, the second with a second fix),
//              tuning-guardrail-revert 6 (three items) and tuning-widening-needs-founder 2: 13 more
//              than the 10 above. tuning-guardrail-revert makes its 6 while the experiment holds
//              attempts per day at half (20 of 40): hq refuses a start past the cap, so the day's
//              count plus 6 must not pass 20. A re-run on the same UTC day is refused once the
//              day's count is above 14. No operation of hq reports the day's count, so the
//              journey cannot check it first: a refused start names hq's own reason, and the
//              count is checked by hand before a run.
//   policy     the two experiment journeys save attempts per day: the guardrail one twice (the
//              founder's start, then the sweep's put-back as `system:tuning`), the widening one
//              twice (the founder's start; a keep saves nothing; then `restorePolicy` puts the
//              kept value back). `restorePolicy` writes only when the value moved. Every run ends
//              with no live experiment, so a re-run is not blocked by the path lock or the open
//              count.
//   sweep      the experiment sweep is global: a journey can find its experiment already decided by
//              the deployed schedule, and asserts the end state rather than who got there first.
//
//   FACTORY_ACCEPTANCE=1   the switch: without it the journeys skip, so a plain `pnpm e2e` never
//                          touches a real org (they spend, grant and open pull requests)
//   HQ_BASE_URL            the org's hq, https://..., also the Origin a signed-in write must carry
//   HQ_AGENT_API_KEY       the agent's key for hq
//   FOUNDER_EMAIL, HQ_FOUNDER_PASSWORD   the founder account made by create-founder
//   SLACK_SIGNING_SECRET, HQ_SLACK_TEAM_ID, HQ_FOUNDERS   the slack journey
//   ACCEPTANCE_GITHUB_REPO  owner/name, the review journey (the gh CLI must be logged in)

/** Why the journeys skip, or false when they run. Evaluated when a file registers its test. */
export const acceptanceSkip: string | false =
  process.env.FACTORY_ACCEPTANCE === "1" && process.env.HQ_BASE_URL
    ? false
    : "acceptance runs only against a deployed org: set FACTORY_ACCEPTANCE=1 and HQ_BASE_URL"

/**
 * Claims a journey for this run, before it writes anything: throws when the same journey was
 * already claimed in this run. e2e 0.22 does not tell a test which target it runs on, but every
 * worker of one run has the same parent (the runner), so a marker file keyed by that parent and
 * the journey says "already ran". Two targets (or a retry) would otherwise run each journey twice
 * against one hq, and the spend journey's second copy could race the first at the cap. A marker
 * older than six hours is a leftover of an earlier run that had the same pid and is replaced.
 */
export function claimRun(journey: string): void {
  const dir = join(tmpdir(), "factory-acceptance")
  mkdirSync(dir, { recursive: true })
  const marker = join(dir, `${process.ppid}-${journey}`)
  try {
    if (Date.now() - statSync(marker).mtimeMs > 6 * 3_600_000) unlinkSync(marker)
  } catch {
    // No marker yet.
  }
  try {
    writeFileSync(marker, `${process.pid}\n`, { flag: "wx" })
  } catch {
    throw new Error(
      `the ${journey} journey already ran in this run: run the acceptance suite with ` +
        "--target desktop --workers 1 (one target), and without retries",
    )
  }
}

/** The value of a required environment variable; the error names it and never its value. */
export function need(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set (the acceptance run reads it from the vault)`)
  return value
}

/** hq's base URL without a trailing slash. */
export const hqBase = (): string => need("HQ_BASE_URL").replace(/\/+$/, "")

/** The hq app's base URL: `<hq>/app`, no trailing slash. */
export const appBase = (): string => `${hqBase()}/app`

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])

/**
 * Throws unless hq's URL is https (or http on this machine, for a local stack): the founder's
 * password and session must not cross a network in clear.
 */
export function assertSecureHq(): void {
  const url = new URL(hqBase())
  const local = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)
  if (url.protocol !== "https:" && !local) {
    throw new Error(`HQ_BASE_URL must be https (http only on localhost), not ${url.origin}`)
  }
}

/**
 * Throws unless the browser's app is the org's hq (E2E_BASE_URL on the same origin as
 * HQ_BASE_URL) and that origin is secure. Called before a session is handed to the browser and
 * before a password is typed; signInThroughApp also checks the page it is typing into.
 */
export function assertAppIsHq(app: App): void {
  if (!app.baseUrl || new URL(app.baseUrl).origin !== new URL(hqBase()).origin) {
    throw new Error("E2E_BASE_URL must be the org's hq (the same URL as HQ_BASE_URL)")
  }
  assertSecureHq()
}

/** Throws unless the page the browser shows is on hq's origin (a redirect elsewhere is caught). */
export async function assertPageIsOnHq(browser: Browser): Promise<URL> {
  const page = new URL(await browser.url())
  if (page.origin !== new URL(hqBase()).origin) {
    throw new Error(`the browser is on ${page.origin}, not on hq: refusing to go on`)
  }
  return page
}

/** A suffix for this run's data: `acceptance-<time and random>`, lowercase, slug-safe. */
export const runTag = (): string =>
  `acceptance-${uniqueId()
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase()}`

/**
 * The synthetic repository for this run's work items and pull requests: `acceptance/<runTag()>`,
 * lower-cased, the characters hq's repo pattern does not take replaced by dashes (see work-repo.ts).
 * A pure function of the run's tag: nothing is sent or created.
 */
export const workRepo = (): string => workRepoOf(runTag())

/** One hq reply: the status and the JSON body (null when the body was not JSON). */
export interface Reply {
  status: number
  json: Record<string, unknown>
}

/** An error reply's code, or undefined. */
export const errorCode = (reply: Reply): string | undefined =>
  (reply.json.error as { code?: string } | undefined)?.code

async function send(
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<Reply> {
  const res = await fetch(
    new URL(path, hqBase()),
    body === undefined
      ? { method, headers }
      : {
          method,
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify(body),
        },
  )
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    // Not JSON: the status carries the news.
  }
  return { status: res.status, json }
}

/** hq as the agent: the organization API key, which can propose and record but never decide. */
export function agentClient() {
  const key = need("HQ_AGENT_API_KEY")
  return {
    get: (path: string) => send("GET", path, { "x-api-key": key }),
    post: (path: string, body: unknown) => send("POST", path, { "x-api-key": key }, body),
    /** One MCP tools/call over Streamable HTTP (stateless, JSON replies). */
    mcp: async (tool: string, args: Record<string, unknown>) => {
      const res = await fetch(new URL("/mcp", hqBase()), {
        method: "POST",
        headers: {
          "x-api-key": key,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: tool, arguments: args },
        }),
      })
      const reply = (await res.json()) as {
        result?: {
          isError?: boolean
          structuredContent?: Record<string, unknown>
          content?: { type: string; text?: string }[]
        }
        error?: unknown
      }
      const result = reply.result
      const text = result?.content?.find((part) => part.type === "text")?.text
      const json = result?.structuredContent ?? (text ? JSON.parse(text) : {})
      return { status: res.status, isError: result?.isError === true || !!reply.error, json }
    },
    /** MCP tools/list: the tool names. */
    mcpTools: async (): Promise<string[]> => {
      const res = await fetch(new URL("/mcp", hqBase()), {
        method: "POST",
        headers: {
          "x-api-key": key,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
      const reply = (await res.json()) as { result?: { tools?: { name: string }[] } }
      return (reply.result?.tools ?? []).map((tool) => tool.name)
    },
  }
}

/** The cookie header a response's Set-Cookie headers make. */
export const cookieOf = (res: Response): string =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ")

/**
 * Signs the founder in by email and returns the session cookie. hq rate-limits sign-ins (HTTP 429
 * with `x-retry-after` seconds), and the journeys sign in several times in a row, so a 429 waits
 * the time it names and tries again, for up to a minute.
 */
async function signInFounder(): Promise<string[]> {
  assertSecureHq()
  const base = hqBase()
  const body = JSON.stringify({
    email: need("FOUNDER_EMAIL"),
    password: need("HQ_FOUNDER_PASSWORD"),
  })
  const giveUp = Date.now() + 60_000
  for (;;) {
    const res = await fetch(new URL("/api/auth/sign-in/email", base), {
      method: "POST",
      headers: { "content-type": "application/json", origin: new URL(base).origin },
      body,
    })
    if (res.status === 200) return res.headers.getSetCookie()
    if (res.status !== 429 || Date.now() > giveUp) {
      throw new Error(`the founder could not sign in to hq: HTTP ${res.status}`)
    }
    const wait = Number(res.headers.get("x-retry-after") ?? res.headers.get("retry-after") ?? 5)
    await new Promise((resolve) => setTimeout(resolve, (Number.isFinite(wait) ? wait : 5) * 1000))
  }
}

const SAME_SITE: Record<string, "Strict" | "Lax" | "None"> = {
  strict: "Strict",
  lax: "Lax",
  none: "None",
}

/** One `Set-Cookie` header as a cookie for the browser, on hq's origin; null for one hq clears. */
function browserCookie(setCookie: string): Cookie | null {
  const [pair = "", ...attributes] = setCookie.split(";").map((part) => part.trim())
  const eq = pair.indexOf("=")
  if (eq < 1) return null
  const cookie: {
    name: string
    value: string
    url: string
    httpOnly?: boolean
    secure?: boolean
    sameSite?: "Strict" | "Lax" | "None"
    expires?: number
  } = { name: pair.slice(0, eq), value: pair.slice(eq + 1), url: hqBase() }
  for (const attribute of attributes) {
    const at = attribute.indexOf("=")
    const key = (at < 0 ? attribute : attribute.slice(0, at)).toLowerCase()
    const value = at < 0 ? "" : attribute.slice(at + 1)
    if (key === "httponly") cookie.httpOnly = true
    else if (key === "secure") cookie.secure = true
    else if (key === "samesite") {
      const same = SAME_SITE[value.toLowerCase()]
      if (same) cookie.sameSite = same
    } else if (key === "max-age") {
      const seconds = Number(value)
      if (!Number.isFinite(seconds) || seconds <= 0) return null
      cookie.expires = Math.floor(Date.now() / 1000) + seconds
    }
  }
  // A cookie named `__Secure-...` is refused by a browser unless it is marked Secure.
  if (cookie.name.startsWith("__Secure-") || cookie.name.startsWith("__Host-")) cookie.secure = true
  return cookie
}

/** What `founderClient()` gives: hq as the founder, and the same session for a browser. */
export interface FounderClient {
  /** The id hq records as `decidedBy` when this founder decides a proposal. */
  userId: string
  /** The session's cookies for `browser.setCookies`, whatever names hq's better-auth gave them. */
  cookies: Cookie[]
  get: (path: string) => Promise<Reply>
  post: (path: string, body: unknown) => Promise<Reply>
}

async function makeFounderClient(): Promise<FounderClient> {
  const setCookies = await signInFounder()
  const headers = {
    cookie: setCookies.map((c) => c.split(";")[0]).join("; "),
    origin: new URL(hqBase()).origin,
  }
  // Who hq says this session is: the id it records as `decidedBy` when this founder decides.
  const session = await send("GET", "/api/auth/get-session", headers)
  const userId = (session.json.user as { id?: string } | undefined)?.id
  if (!userId) throw new Error("hq's get-session did not name the signed-in founder")
  return {
    userId,
    cookies: setCookies.map(browserCookie).filter((cookie): cookie is Cookie => cookie !== null),
    get: (path: string) => send("GET", path, headers),
    post: (path: string, body: unknown) => send("POST", path, headers, body),
  }
}

const FOUNDER_MEMO = Symbol.for("factory.acceptance.founderClient")

/**
 * hq as the founder: a session from the email sign-in, sent with hq's own origin (a signed-in
 * write must come from a trusted origin, and hq trusts its configured base URL).
 *
 * Memoised, so a run signs in once however many journeys ask: hq limits sign-ins to 5 per minute
 * (see SIGN-INS above). The worker process runs every file of a `--workers 1` run, so the one
 * promise is kept on `globalThis` (it survives a module being loaded again) and is dropped when
 * the sign-in fails, so the next journey tries again rather than reusing a failure.
 */
export function founderClient(): Promise<FounderClient> {
  const memo = globalThis as { [FOUNDER_MEMO]?: Promise<FounderClient> }
  memo[FOUNDER_MEMO] ??= makeFounderClient().catch((error: unknown) => {
    delete memo[FOUNDER_MEMO]
    throw error
  })
  return memo[FOUNDER_MEMO]
}

/**
 * Types the founder's credentials into the app's sign-in form (already on screen) and waits until
 * the form is gone. Before every fill it checks that the page is hq's own `/app/sign-in` (not a
 * page a redirect led to). A 429 shows "Too many attempts. Try again in N seconds." in the form:
 * the wait for those N seconds is an `expect.poll` on the clock (its timeout is the wait), then the
 * form is submitted again, up to three times in all. A wrong password or any other error in the
 * form throws. The journey must run with `trace: "off"` and `video: "off"`: the password is typed.
 */
export async function signInThroughApp(screen: Screen, app: App, browser: Browser): Promise<void> {
  assertAppIsHq(app)
  const email = screen.getByLabel("Email")
  const alert = screen.getByRole("alert")
  const limited = alert.filter({ hasText: "Too many attempts" })
  // The form must be on screen first: a form that has not rendered yet also reads as "hidden".
  await expect(email).toBeVisible()
  for (let attempt = 0; attempt < 3; attempt++) {
    const page = await assertPageIsOnHq(browser)
    if (!page.pathname.startsWith("/app/sign-in")) {
      throw new Error(`refusing to type the password on ${page.pathname}: not hq's app sign-in`)
    }
    await email.fill(need("FOUNDER_EMAIL"))
    await screen.getByLabel("Password").fill(need("HQ_FOUNDER_PASSWORD"))
    await screen.getByRole("button", "Sign in").tap()
    // Signed in (the form is gone), or the form says why not.
    await expect
      .poll(async () => (await email.isHidden()) || (await alert.isVisible()), { timeout: 20_000 })
      .toBe(true)
    if (await email.isHidden()) return
    if (!(await limited.isVisible())) {
      throw new Error(`the sign-in form refused the founder: ${await alert.textContent()}`)
    }
    const shown = /(\d+) seconds?/.exec((await limited.textContent()) ?? "")
    const seconds = shown ? Number(shown[1]) : 5
    const until = Date.now() + seconds * 1000
    await expect
      .poll(() => Date.now() >= until, { timeout: seconds * 1000 + 5000, interval: 500 })
      .toBe(true)
  }
  throw new Error("the app's sign-in form kept answering 'Too many attempts'")
}

/**
 * Opens a page of the app (`path` is inside it, such as "/approvals") signed in as the founder
 * without typing the password: the session founderClient() made is put in the browser as cookies.
 * It waits for the app's navigation. If the form is what shows (the browser did not take the
 * cookie), it falls back to the app's own sign-in form. Never click Sign out in a journey that
 * used this: that ends the session every other journey shares.
 */
export async function openAppAsFounder(
  app: App,
  browser: Browser,
  screen: Screen,
  path: string,
): Promise<void> {
  assertAppIsHq(app)
  const founder = await founderClient()
  await browser.setCookies(founder.cookies)
  await app.open(`/app${path}`)
  await assertPageIsOnHq(browser)
  // Either the app drew its navigation (signed in) or its sign-in form. A locator `or` is not used:
  // e2e 0.22 cannot combine a label query with a role query.
  const email = screen.getByLabel("Email")
  const nav = screen.getByRole("navigation", "Primary")
  await expect
    .poll(async () => (await nav.isVisible()) || (await email.isVisible()), { timeout: 20_000 })
    .toBe(true)
  await assertPageIsOnHq(browser)
  if (await email.isVisible()) await signInThroughApp(screen, app, browser)
}

/**
 * Runs `look` (what the page shows) between two reads of hq and says whether hq held still.
 * Journeys compare a screen with hq's own numbers; on a live org a run can finish or a proposal
 * can arrive between the page's fetch and the journey's, so they use this with
 * `expectPageToAgreeWithHq`.
 */
export async function readAround<H, S>(
  read: () => Promise<H>,
  look: () => Promise<S>,
): Promise<{ hq: H; seen: S; held: boolean }> {
  const before = await read()
  const seen = await look()
  const after = await read()
  return { hq: before, seen, held: JSON.stringify(before) === JSON.stringify(after) }
}

/**
 * Retries `check` until it returns "" (the page and hq agree), for up to 90 seconds. A check that
 * returns text means they differ (or hq moved while it read): the page is reloaded, so it asks hq
 * again, and `check` runs again. The last difference is the failure message.
 */
export async function expectPageToAgreeWithHq(
  browser: Browser,
  ready: Locator,
  check: () => Promise<string>,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const difference = await check()
        if (difference === "") return ""
        await browser.reload()
        await expect(ready).toBeVisible()
        return difference
      },
      { timeout: 90_000, interval: 1000 },
    )
    .toBe("")
}

/** The proposal a list reply holds, by id. */
export interface ProposalView {
  id: string
  status: string
  decidedBy: string | null
  proposedBy: { type: string; id: string }
  title: string
}

/** One proposal's current state, looked up in the newest page of the list. */
export async function proposalById(
  client: { get: (path: string) => Promise<Reply> },
  id: string,
): Promise<ProposalView | undefined> {
  const list = await client.get("/v1/proposals?limit=100")
  return (list.json.proposals as ProposalView[]).find((p) => p.id === id)
}

/** The founders hq lists: Slack user ids, from HQ_FOUNDERS (`<who>=<slack user id>,...`). */
export function founderSlackUsers(): string[] {
  return need("HQ_FOUNDERS")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => entry.slice(entry.lastIndexOf("=") + 1).trim())
}

/**
 * Slack's signed POST for a button click, sent to hq's own /v1/slack/actions (what the agent
 * forwards): the real signing secret and workspace of the org, a made-up or real Slack user.
 */
export async function slackClick(
  user: string,
  actionId: string,
  options: { badSignature?: boolean; staleBySeconds?: number } = {},
): Promise<{ status: number; text: string }> {
  const team = need("HQ_SLACK_TEAM_ID")
  const rawBody = `payload=${encodeURIComponent(
    JSON.stringify({
      type: "block_actions",
      team: { id: team },
      user: { id: user, team_id: team, name: "acceptance" },
      channel: { id: "C0ACCEPT" },
      message: { ts: "1700000000.000100", thread_ts: "1700000000.000100" },
      trigger_id: `trigger-${crypto.randomUUID()}`,
      actions: [
        { action_id: actionId, block_id: "b", value: actionId, action_ts: `${Date.now() / 1000}` },
      ],
    }),
  )}`
  const timestamp = String(Math.floor(Date.now() / 1000) - (options.staleBySeconds ?? 0))
  const signature = options.badSignature
    ? `v0=${"0".repeat(64)}`
    : `v0=${createHmac("sha256", need("SLACK_SIGNING_SECRET")).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`
  const res = await fetch(new URL("/v1/slack/actions", hqBase()), {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": signature,
    },
    body: rawBody,
  })
  const json = (await res.json().catch(() => ({}))) as { text?: string }
  return { status: res.status, text: json.text ?? "" }
}

// ---------------------------------------------------------------------------------------------
// The work pipeline journeys (work-pipeline, work-decisions, work-reopen): hq's work items on a
// synthetic repository, recorded by a stand-in for the agent's pipeline.
// ---------------------------------------------------------------------------------------------

/** The client of hq's agent key the stand-in needs: `agentClient()` gives it, a test may fake it. */
export type AgentApi = Pick<ReturnType<typeof agentClient>, "get" | "post">

/** What a founder's read of one work item says (the fields the journeys look at). */
export interface WorkItemFacts {
  id: string
  displayId: string
  title: string
  state: string
  cycle: number
  attention: string | null
  card: { label: string; detail: string }
  attempts: { used: number; limit: number | null; running: boolean }
  attemptList: {
    id: string
    number: number
    kind: string
    status: string
    result: string | null
    branch: string | null
    reviewer: { verdict: string; headSha?: string } | null
  }[]
  contract: { text: string; verifier: { kind: string } }[]
  questions: {
    id: string
    status: string
    answeredOptionId: string | null
    answeredBy: string | null
  }[]
  pullRequest: {
    number: number
    url: string
    state: string
    headSha: string
    mergedAt: string | null
  } | null
  mergeApproval: { status: string; headSha: string; decidedBy: string | null } | null
  signal: { source: string; occurrences: number } | null
}

/** One work item as a founder (or any caller that may read) sees it: 200 or an error naming why. */
export async function workItemOf(
  reader: { get: (path: string) => Promise<Reply> },
  itemId: string,
): Promise<WorkItemFacts> {
  const reply = await reader.get(`/v1/work-items/${itemId}`)
  if (reply.status !== 200) {
    throw new Error(`reading work item ${itemId}: hq answered ${reply.status} ${errorCode(reply)}`)
  }
  return reply.json as unknown as WorkItemFacts
}

/** What a work item the stand-in recorded is called, and where its pull request lives. */
export interface FakeWork {
  itemId: string
  displayId: string
  repo: string
  issue: number
  title: string
  /** The pull request number: the issue's own, so one repo never holds two with one number. */
  number: number
  branch: string
  url: string
  /** The head the pull request is at (a push gives the next `FakeWork` a new one). */
  headSha: string
}

/** What `ask` leaves open for a founder. */
export interface FakeQuestion extends FakeWork {
  questionId: string
  options: { id: string; label: string }[]
  defaultOptionId: string
}

/** A commit id that depends on its seed: 40 hex digits. */
const commitOf = (seed: string): string => createHash("sha1").update(seed).digest("hex")

function replyText(reply: Reply): string {
  const error = reply.json.error as { code?: string; message?: string } | undefined
  return `${reply.status} ${error?.code ?? ""} ${error?.message ?? ""}`.trim()
}

/**
 * The journeys' stand-in for the agent's pipeline: no model, no GitHub, nothing on the agent's
 * side. It calls hq with the agent's key (REST), in the order the Foreman stations record: the
 * signal, an investigation (`start_attempt`, `set_contract`, `finish_attempt investigated`), a fix
 * (`start_attempt`, `heartbeat_attempt` with the branch and the files, `record_pull_request` open
 * on the synthetic repo from `workRepo()`, `finish_attempt approved` with a reviewer verdict that
 * names the head it read). That is two attempts, and hq then waits for a founder to approve the
 * merge. The key can record these facts and nothing else: it cannot decide anything.
 *
 * Every step is one call that must answer 200 (the error carries hq's code and message, never the
 * key), so a journey fails where hq refused, not later. `touched` lists the ids of the items it
 * made, for `endWork`.
 */
export function fakeAgent(agent: AgentApi) {
  const touched: string[] = []

  const send = async (path: string, body: unknown, what: string): Promise<Reply> => {
    const reply = await agent.post(path, body)
    if (reply.status !== 200) throw new Error(`${what}: hq answered ${replyText(reply)}`)
    return reply
  }

  const workOf = (
    made: { itemId: string; displayId: string },
    spec: { repo: string; issue: number; title: string },
  ): FakeWork => ({
    itemId: made.itemId,
    displayId: made.displayId,
    repo: spec.repo,
    issue: spec.issue,
    title: spec.title,
    number: spec.issue,
    branch: `factory/acceptance-${spec.issue}`,
    url: `https://github.com/${spec.repo}/pull/${spec.issue}`,
    headSha: commitOf(`${spec.repo}#${spec.issue}:head:1`),
  })

  /** `record_pull_request`: the whole set, as the agent sends it on every event. */
  const recordPullRequest = (work: FakeWork, extra: Record<string, unknown>) =>
    send(
      "/v1/pull-requests",
      {
        itemId: work.itemId,
        branch: work.branch,
        number: work.number,
        url: work.url,
        base: "main",
        headSha: work.headSha,
        isDraft: false,
        state: "open",
        additions: 12,
        deletions: 3,
        files: 2,
        checks: [{ name: "build", state: "passed" }],
        ...extra,
      },
      "record_pull_request",
    )

  const startAttempt = async (work: FakeWork, kind: "investigate" | "fix", ref: string) => {
    const started = await send(
      `/v1/work-items/${work.itemId}/attempts`,
      {
        kind,
        externalRef: `${work.branch}:${ref}`,
        // The first fix records the agent's limit, once. 3 is the agent's MAX_ATTEMPTS_PER_ITEM
        // (apps/agent/agent/lib/constants.ts, lab): the one source of the number, which a template
        // cannot import. The journeys need room for the second fix of `reReview`, never more.
        ...(ref === "fix" ? { attemptLimit: 3 } : {}),
      },
      `start_attempt ${kind}`,
    )
    return started.json.id as string
  }

  /** `record_signal`: a GitHub issue of the synthetic repo; the same `issue` and `occurrence` is a redelivery. */
  async function signal(spec: {
    repo: string
    issue: number
    title: string
    /** Which report of the issue: a different one is a new signal with the same dedupe key. */
    occurrence?: string
  }): Promise<FakeWork & { outcome: string }> {
    const dedupeKey = `github-issue:${spec.repo}#${spec.issue}`
    const reply = await send(
      "/v1/signals",
      {
        source: "github_issue",
        externalId: `${dedupeKey}:${spec.occurrence ?? "opened"}`,
        dedupeKey,
        repo: spec.repo,
        title: spec.title,
        summary: `${spec.title}.`,
        url: `https://github.com/${spec.repo}/issues/${spec.issue}`,
        payload: { body: "Made by the acceptance run, on a repository that does not exist." },
      },
      "record_signal",
    )
    const made = {
      itemId: reply.json.itemId as string,
      displayId: reply.json.displayId as string,
    }
    if (!touched.includes(made.itemId)) touched.push(made.itemId)
    return { ...workOf(made, spec), outcome: reply.json.outcome as string }
  }

  /** The investigation: start, the contract the fix will be held to, finish `investigated`. */
  async function investigate(work: FakeWork): Promise<void> {
    const attemptId = await startAttempt(work, "investigate", "investigate")
    await send(
      `/v1/work-items/${work.itemId}/contract`,
      {
        items: [
          { text: "The reported flow works again", verifier: { kind: "reviewer" } },
          { text: "The checks of the pull request pass", verifier: { kind: "ci" } },
        ],
      },
      "set_contract",
    )
    await send(
      `/v1/attempts/${attemptId}/finish`,
      {
        result: "investigated",
        note: "Reproduced it and found the cause.",
        files: ["src/acceptance/flow.ts"],
      },
      "finish_attempt investigated",
    )
  }

  /** A fix that reaches review: the branch, the pull request, an approving reviewer at `work.headSha`. */
  async function fix(work: FakeWork, ref = "fix"): Promise<void> {
    const attemptId = await startAttempt(work, "fix", ref)
    await send(
      `/v1/attempts/${attemptId}/heartbeat`,
      {
        branch: work.branch,
        files: ["src/acceptance/flow.ts", "src/acceptance/flow.test.ts"],
        note: "The change and a test for it are on the branch.",
      },
      "heartbeat_attempt",
    )
    await recordPullRequest(work, {})
    await send(
      `/v1/attempts/${attemptId}/finish`,
      {
        result: "approved",
        note: "The fix is in the pull request.",
        reviewer: {
          verdict: "approve",
          summary: "The guard is right and tested.",
          headSha: work.headSha,
        },
      },
      "finish_attempt approved",
    )
  }

  return {
    /** The ids of the items this stand-in made, in order. */
    touched,
    signal,
    investigate,
    fix,

    /** A signal taken through to an open pull request and a pending merge approval (two attempts). */
    async toReview(spec: { repo: string; issue: number; title: string }): Promise<FakeWork> {
      const work = await signal(spec)
      await investigate(work)
      await fix(work)
      return work
    },

    /**
     * A signal an investigation asked a founder about and ended `needs_answer`: the item waits for
     * an answer. It records one open question with two options and a recommended default.
     */
    async ask(spec: { repo: string; issue: number; title: string }): Promise<FakeQuestion> {
      const work = await signal(spec)
      const attemptId = await startAttempt(work, "investigate", "investigate")
      const options = [
        { id: "patch", label: "Patch the guard" },
        { id: "rewrite", label: "Rewrite the flow" },
      ]
      const asked = await send(
        `/v1/work-items/${work.itemId}/questions`,
        {
          prompt: "Patch the guard, or rewrite the flow?",
          options,
          defaultOptionId: "patch",
          attemptId,
        },
        "ask_question",
      )
      await send(
        `/v1/attempts/${attemptId}/finish`,
        { result: "needs_answer", note: "Waiting for a founder." },
        "finish_attempt needs_answer",
      )
      return { ...work, questionId: asked.json.id as string, options, defaultOptionId: "patch" }
    },

    /**
     * A retry after a founder's card was loaded: a second fix pushes a new head (hq voids the
     * approval bound to the old one) and its reviewer approves that head, so the approval a
     * founder can give now is for the new head. Returns the work at the new head.
     */
    async reReview(work: FakeWork): Promise<FakeWork> {
      const next = { ...work, headSha: commitOf(`${work.repo}#${work.number}:head:2`) }
      await fix(next, "fix-2")
      return next
    },

    /** `record_pull_request` merged: hq stamps the merge with its own clock (`mergedAt` is not sent). */
    async merge(work: FakeWork): Promise<void> {
      await recordPullRequest(work, { state: "merged", mergedBy: "acceptance" })
    },

    /** `run_verification_sweep`: the reply, whatever its status. */
    sweep: (): Promise<Reply> => agent.post("/v1/work/verification-sweep", {}),
  }
}

/**
 * Ends a work journey: stops every item it made, through the founder (a founder's decision: the
 * agent's key cannot), so the board stays clean, then raises what went wrong. `journeyError` is
 * the journey's own failure, kept so a failing cleanup cannot hide it (it is thrown first, with
 * the cleanup's trouble named beside it). A reopened item can only be stopped once hq has
 * retriaged it, so one sweep runs first when any is reopened; an item that is done or stopped
 * already is left alone. Every read and every stop is tried for its own item and a failure goes
 * into the problems it reports, so one item hq will not read or stop never leaves a later one on
 * the board. Call it after the journey's own try/catch, never from a `finally`.
 */
export async function endWork(
  founder: Pick<FounderClient, "get" | "post">,
  itemIds: readonly string[],
  journeyError: { error: unknown } | null,
): Promise<void> {
  const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
  const problems: string[] = []
  const causes: unknown[] = []
  const failed = (what: string, error: unknown) => {
    problems.push(`${what}: ${messageOf(error)}`)
    causes.push(error)
  }

  let reopened = false
  for (const id of itemIds) {
    try {
      if ((await workItemOf(founder, id)).state === "reopened") reopened = true
    } catch (error) {
      failed(`reading ${id}`, error)
    }
  }
  if (reopened) {
    try {
      const sweep = await founder.post("/v1/work/verification-sweep", {})
      if (sweep.status !== 200) problems.push(`the sweep answered ${sweep.status}`)
    } catch (error) {
      failed("the sweep", error)
    }
  }
  for (const id of itemIds) {
    try {
      const state = (await workItemOf(founder, id)).state
      if (state === "done" || state === "stopped") continue
      const stopped = await founder.post(`/v1/work-items/${id}/stop`, {})
      if (stopped.status !== 200) {
        problems.push(`stopping ${id} (${state}) answered ${stopped.status} ${errorCode(stopped)}`)
      }
    } catch (error) {
      failed(`stopping ${id}`, error)
    }
  }

  if (problems.length === 0) {
    if (journeyError) throw journeyError.error
    return
  }
  const cleanup = `the journey left work behind: ${problems.join("; ")}`
  if (journeyError) {
    throw new AggregateError(
      [journeyError.error, ...causes],
      `${messageOf(journeyError.error)} (and the cleanup failed too: ${cleanup})`,
      { cause: journeyError.error },
    )
  }
  throw new AggregateError(causes, cleanup, causes.length > 0 ? { cause: causes[0] } : undefined)
}

// ---------------------------------------------------------------------------------------------
// The Phase 5 journeys (autonomy-policy, autonomy-pause, readiness): the autonomy policy, the kill
// switch and readiness, driven as the founder and as the agent's key.
// ---------------------------------------------------------------------------------------------

/**
 * The hash `get_autonomy_policy.decisionsHash` has while the founders' decisions are the shipped
 * ones (`FOUNDER_DECISIONS`, pinned in apps/hq `policy/decisions.test.ts`). It is a second literal
 * on purpose: flipping a decision changes hq's hash, and these journeys then fail until someone
 * edits it too, so a flip is never silent on an org.
 */
export const DECIDED_HASH = "b4db50d3991f9454d86de162a8ec78504baad2344f562e64e46bdc03e34a11dc"

/** Policy values as hq reads them (the keys the journeys touch; the rest passes through). */
export interface PolicyFacts {
  autonomy: Record<string, string>
  tiers: {
    tier1: { paths: string[]; checks: string }
    tier2: {
      paths: string[]
      journeys: { id: string; name: string; paths: string[] }[]
      checks: string
    }
    tier3: { checks: string }
  }
  attempts: { perItem: number; perDay: number; turnLimit: number; timeoutMinutes: number }
  flags: {
    autoDispatch: boolean
    autoMergeByPolicy: boolean
    defaultAfterTimeout: boolean
    defaultAfterMinutes: number
  }
  [key: string]: unknown
}

/** What `get_autonomy_policy` says (the fields the journeys read). */
export interface AutonomyFacts {
  version: number
  policy: PolicyFacts
  updatedAt: string | null
  updatedBy: string | null
  decisions: { autoDispatch: boolean; autoMerge: boolean; defaultAfterTimeout: boolean }
  decisionsHash: string
  pause: { paused: boolean; since: string | null; by: string | null; note: string | null }
  autopilot: { on: boolean; reason: string }
  enforcement: Record<string, "enforced" | "recorded">
  unlocks: { level: string; state: string; blockedByDecision: boolean }[] | null
}

/** One row of the policy audit (`list_policy_audit`). */
export interface AuditFacts {
  seq: number
  at: string
  kind: string
  actorType: string
  actorId: string
  subject: string | null
  reason: string | null
  message: string | null
  detail: Record<string, unknown> | null
}

/** One saved version of the policy (`list_policy_changes`). */
export interface PolicyChangeFacts {
  version: number
  at: string
  by: string
  note: string | null
  changes: { path: string; before: unknown; after: unknown }[]
}

/** The screen's name for each signal class (the group "Level for <name>" on the Runner screen). */
export const CLASS_NAMES: Record<string, string> = {
  github_issue: "GitHub issue",
  ci_failure: "CI failure on main",
  manual: "Manual item",
  sentry: "Sentry error",
  posthog: "PostHog signal",
  readiness_setup: "Readiness setup",
}

/** A JSON value with every object's keys sorted, so two reads of one policy compare equal. */
export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, child]) => [key, sort(child)]),
          )
        : v
  return JSON.stringify(sort(value))
}

/** `get_autonomy_policy` as a caller that may read sees it: 200 or an error naming why. */
export async function autonomyOf(reader: {
  get: (path: string) => Promise<Reply>
}): Promise<AutonomyFacts> {
  const reply = await reader.get("/v1/autonomy/policy")
  if (reply.status !== 200) {
    throw new Error(`reading the autonomy policy: hq answered ${replyText(reply)}`)
  }
  return reply.json as unknown as AutonomyFacts
}

/** The newest rows of the policy audit of one kind (at most 100), newest first. */
export async function auditOf(
  reader: { get: (path: string) => Promise<Reply> },
  kind: string,
): Promise<AuditFacts[]> {
  const reply = await reader.get(`/v1/autonomy/audit?kind=${kind}&limit=100`)
  if (reply.status !== 200) {
    throw new Error(`reading the ${kind} audit: hq answered ${replyText(reply)}`)
  }
  return (reply.json as unknown as { events: AuditFacts[] }).events
}

/** The newest saved versions of the policy, newest first. */
export async function policyChangesOf(reader: {
  get: (path: string) => Promise<Reply>
}): Promise<PolicyChangeFacts[]> {
  const reply = await reader.get("/v1/autonomy/policy/changes?limit=20")
  if (reply.status !== 200) {
    throw new Error(`reading the policy change log: hq answered ${replyText(reply)}`)
  }
  return (reply.json as unknown as { changes: PolicyChangeFacts[] }).changes
}

/** What an autonomy journey keeps so its ending can put hq back. */
export interface AutonomyRun {
  /** hq's policy, pause included, before the journey did anything. */
  found: AutonomyFacts
  /** When the journey began (this machine's clock). */
  startedAt: Date
  /**
   * The pause this journey made, once it made one: the note it carries (the run's tag is in it)
   * and the time hq gave it. Only a pause with this note that began no earlier than `notBefore` is
   * ever lifted by the journey's ending.
   */
  pause: { note: string; notBefore: Date } | null
  /** The run's tag (`runTag()`), put in every note the ending writes so a row traces to its run. */
  tag: string
  /**
   * The policy save this journey makes, once it makes one: the note it carries and, once the
   * journey has read it, the version hq gave it. The ending restores the policy found only when
   * the stored version is still this one (a founder's later save is never written over); a journey
   * that saves no policy leaves this null and restores nothing.
   */
  policy: { note: string; version: number | null } | null
}

/**
 * How far this machine's clock may run ahead of hq's before the pause journey has read the time hq
 * gave its pause: the margin taken off the run's start. The pause's note carries the run's tag, so
 * a margin cannot make a founder's pause look like the run's.
 */
export const CLOCK_SKEW_MS = 120_000

/**
 * Starts an autonomy journey: reads what hq holds. A pause that is already on is a founder's kill
 * switch and not the journey's to lift: it refuses to start (the ending would otherwise report it
 * as a pause it did not make), saying how to go on.
 */
export async function beginAutonomy(
  founder: Pick<FounderClient, "get">,
  tag: string,
): Promise<AutonomyRun> {
  const found = await autonomyOf(founder)
  if (found.pause.paused) {
    throw new Error(
      `agents are paused (note ${JSON.stringify(found.pause.note)}, since ${found.pause.since}) ` +
        "and the pause is not this run's: resume them from Runner and policy and run this again",
    )
  }
  return { found, startedAt: new Date(), pause: null, tag, policy: null }
}

/**
 * Ends an autonomy journey: puts hq back as it was found, then stops the work items it made
 * (`endWork`), and raises what went wrong with the journey's own error first. Two things are put
 * back, each tried on its own:
 *  - a pause. A pause is a founder's kill switch: only one whose note is the run's own and that
 *    began no earlier than the run's pause (`pauseVerdict`) is resumed. Any other pause is left in
 *    place and reported as a problem.
 *  - the policy, and only the run's own change to it. A journey that saved a policy (`run.policy`)
 *    has it restored by saving the one found with `baseVersion` = the version the run's own save
 *    got, so hq's stale-version CONFLICT answers if anyone saved since. It writes only when the run's
 *    save was the very next version after the one found (a co-founder's save in between would make it
 *    later: restoring the version found would undo theirs) and is still the stored one. In every other
 *    case (a co-founder saved before or after, or the run saved nothing and the policy moved) nothing is
 *    written: it is left in place and reported as a problem, never saved over.
 * Call it after the journey's own try/catch, never from a `finally`.
 */
export async function endAutonomy(
  founder: Pick<FounderClient, "get" | "post">,
  run: AutonomyRun,
  itemIds: readonly string[],
  journeyError: { error: unknown } | null,
): Promise<void> {
  const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
  const problems: string[] = []
  try {
    const now = await autonomyOf(founder)
    const verdict = pauseVerdict(now.pause, {
      notes: run.pause ? [run.pause.note] : [],
      notBefore: run.pause?.notBefore ?? run.startedAt,
    })
    if (verdict.action === "resume") {
      const resumed = await founder.post("/v1/autonomy/resume", {
        note: `${run.pause?.note} (the run's own pause, lifted)`,
      })
      if (resumed.status !== 200) problems.push(`resuming agents: ${replyText(resumed)}`)
    } else if (verdict.action === "report") {
      problems.push(verdict.message)
    }
  } catch (error) {
    problems.push(`checking the pause: ${messageOf(error)}`)
  }
  try {
    const now = await autonomyOf(founder)
    const own = run.policy
    let saved = own?.version ?? null
    if (own && saved === null) {
      // The save may have landed without the journey reading its version: the run's note names it.
      const log = await policyChangesOf(founder)
      saved = log.find((change) => change.note === own.note)?.version ?? null
    }
    if (saved === null) {
      if (canonicalJson(now.policy) !== canonicalJson(run.found.policy)) {
        problems.push(
          `the policy is at version ${now.version} and differs from the one found, and this run ` +
            "saved none: it is someone else's change and is left in place",
        )
      }
    } else if (saved !== Math.max(run.found.version + 1, 1)) {
      // hq's next version is the stored one plus one (never below 1). A run whose save came later
      // was built on a version someone else saved after the one found: restoring the found policy
      // would undo that save too, so the whole state is left in place.
      problems.push(
        `the version this run saved (${saved}) is not the next one after the version found ` +
          `(${run.found.version}): someone saved in between, so the policy is left in place`,
      )
    } else if (now.version !== saved) {
      problems.push(
        `the policy is at version ${now.version}, not the version ${saved} this run saved: someone ` +
          "saved after the run, so the run's own change is left in place with theirs",
      )
    } else if (canonicalJson(now.policy) !== canonicalJson(run.found.policy)) {
      const restored = await founder.post("/v1/autonomy/policy", {
        baseVersion: saved,
        policy: run.found.policy,
        note: `acceptance ${run.tag}: the policy this run found`,
      })
      if (restored.status !== 200) problems.push(`restoring the policy: ${replyText(restored)}`)
    }
  } catch (error) {
    problems.push(`restoring the policy: ${messageOf(error)}`)
  }

  const left =
    problems.length === 0
      ? null
      : new Error(`the journey left autonomy state behind: ${problems.join("; ")}`)
  const first =
    journeyError && left
      ? {
          error: new AggregateError(
            [journeyError.error, left],
            `${messageOf(journeyError.error)} (and ${left.message})`,
            { cause: journeyError.error },
          ),
        }
      : (journeyError ?? (left ? { error: left } : null))
  await endWork(founder, itemIds, first)
}

/**
 * The one repository the readiness journey keeps its results under, whatever the run: hq keeps
 * results for at most five repos for good, so a repo per run would use them all up. It is lower
 * case `owner/name`, as hq's readiness operations take it, and names no real repository.
 */
export const READINESS_REPO = "acceptance/readiness"

/** hq keeps readiness results for at most this many repos (its own constant, `READINESS_REPO_CAP`). */
export const READINESS_REPO_CAP = 5

/**
 * The checks the readiness journey attests, in order: the first of them that is not passing
 * already. A founder's attestation lasts 30 days and no probe result takes it back, so an earlier
 * run's attestation keeps its check passing and the next run takes the next one: FOUR runs in 30
 * days on one database, and the fifth fails saying so. The two undo checks (`feature_flags`,
 * `revert_rollback`) are NEVER in this list: a founder's attestation of them is the human gate of
 * every auto-merge unlock, and a script must not give it, not even on a synthetic repository.
 */
export const READINESS_ATTEST_ORDER = [
  "seeded_data",
  "preview_deploys",
  "source_maps",
  "session_replay",
] as const

/** What a probe run of the agent records for a repo like the mock's (a probe never proves the rest). */
export const READINESS_RESULTS = [
  {
    checkId: "one_command",
    status: "pass",
    detail: "pnpm dev and pnpm test are in package.json",
    evidence: ["package.json scripts: dev, test"],
  },
  {
    checkId: "release_tracking",
    status: "pass",
    detail: "Every deploy creates a Sentry release",
    evidence: ["sentry releases: 12 in 30 days"],
  },
  {
    checkId: "seeded_data",
    status: "partial",
    detail: "A reset script exists; nothing shows it gives every run the same data",
    evidence: ["scripts/seed.ts"],
  },
  { checkId: "preview_deploys", status: "unknown", detail: "Not probed; attest it", evidence: [] },
  {
    checkId: "source_maps",
    status: "unknown",
    detail: "Not probed: no Sentry account is connected",
    evidence: [],
  },
  {
    checkId: "session_replay",
    status: "unknown",
    detail: "Not probed: no PostHog account is connected",
    evidence: [],
  },
  {
    checkId: "e2e_core_journeys",
    status: "partial",
    detail: "3 of 5 journeys have an end-to-end test",
    evidence: ["e2e/signup.spec.ts", "e2e/login.spec.ts", "e2e/checkout.spec.ts"],
    data: {
      journeys: [
        { id: "signup", covered: true },
        { id: "login", covered: true },
        { id: "checkout", covered: true },
        { id: "invoice-export", covered: false },
        { id: "billing-settings", covered: false },
      ],
    },
  },
  {
    checkId: "e2e_on_production",
    status: "missing",
    detail: "No scheduled workflow runs the suite against production",
    evidence: [],
  },
  {
    checkId: "feature_flags",
    status: "partial",
    detail: "A flag provider is wired in; no probe can vouch for the defaults",
    evidence: ["src/flags.ts"],
  },
  {
    checkId: "revert_rollback",
    status: "unknown",
    detail: "Not probed: no deploy history is readable",
    evidence: [],
  },
] as const

/** One readiness check as hq reports it (the fields the journey reads). */
export interface ReadinessCheckFacts {
  id: string
  name: string
  /** The static line under the name: with the name it picks the check's row out of the page. */
  detail: string
  status: "pass" | "partial" | "missing" | "unknown"
  source: "probe" | "attested" | "none"
  attestable: boolean
  probedAt: string | null
  expiresAt: string | null
  attestedBy: string | null
}

/** One repo's readiness as hq reports it. */
export interface ReadinessRepoFacts {
  repo: string
  probedAt: string | null
  passing: number
  total: number
  groups: { id: string; name: string; checks: ReadinessCheckFacts[] }[]
  unlocks: { level: string; state: string; blockedByDecision: boolean }[]
  setups: {
    checkId: string
    journeyId: string | null
    title: string
    open: { itemId: string; displayId: string } | null
  }[]
  probeRequestedAt: string | null
}

/** `get_readiness`: every repo hq knows, or one when `repo` is given. */
export async function readinessOf(
  reader: { get: (path: string) => Promise<Reply> },
  repo?: string,
): Promise<ReadinessRepoFacts[]> {
  const query = repo === undefined ? "" : `?repo=${encodeURIComponent(repo)}`
  const reply = await reader.get(`/v1/readiness${query}`)
  if (reply.status !== 200) {
    throw new Error(`reading readiness: hq answered ${replyText(reply)}`)
  }
  return (reply.json as unknown as { repos: ReadinessRepoFacts[] }).repos
}

/** A public text of hq (OpenAPI, llms.txt): the status and the body, read without a credential. */
export async function publicText(path: string): Promise<{ status: number; text: string }> {
  const res = await fetch(new URL(path, hqBase()))
  return { status: res.status, text: await res.text() }
}

// ---------------------------------------------------------------------------------------------
// The Phase 6 journeys (intent-goal-items, design-comment-accept): a goal, a spec and the items it
// becomes, and a design with a pinned comment and an accept, recorded by stand-ins for the agent.
// No model, no GitHub: the stand-ins call hq with the agent's key and copy the agent's own
// deterministic fakes (apps/agent/agent/lib/intent/drafters.ts), which this file may not import.
// ---------------------------------------------------------------------------------------------

/** A spec's fields as hq stores them (a spec is parsed by hq; the journeys only copy it). */
export interface SpecFieldsFacts {
  outcome: string
  outOfScope: string[]
  riskTier: 1 | 2 | 3
  riskNote: string
  checks: { key: string; text: string; method: string; detail?: string }[]
  steps: { key: string; text: string; role: string; detail?: string }[]
}

/** What a read of a spec says (the fields the journeys look at). */
export interface SpecFacts {
  id: string
  slug: string
  title: string
  repo: string
  version: number
  refinedByAgent: boolean
  readable: boolean
  fields: SpecFieldsFacts | null
  steps: {
    key: string
    text: string
    role: string
    item: { id: string; displayId: string; state: string } | null
  }[]
  itemsCreated: number
  itemsPlanned: number
  refinement: { id: string; status: string; requestedAt: string; proposalId: string | null } | null
}

/** hq's own limit on a spec's steps (`SPEC_LIMITS.steps`, apps/hq/src/intent/constants.ts). */
const SPEC_MAX_STEPS = 12

/** One spec as a caller that may read sees it: 200 or an error naming why. */
export async function specOf(
  reader: { get: (path: string) => Promise<Reply> },
  ref: string,
): Promise<SpecFacts> {
  const reply = await reader.get(`/v1/specs/${ref}`)
  if (reply.status !== 200) {
    throw new Error(`reading spec ${ref}: hq answered ${replyText(reply)}`)
  }
  return reply.json as unknown as SpecFacts
}

/**
 * The stand-in for the agent's refinement: it answers THIS run's request (the one of the spec it is
 * given) with a proposal that is the spec's own fields and one more step, `refine-<n>`, role
 * builder (the agent's `fakeSpecDrafter`, byte for byte, without reading the founder's words). It
 * calls hq with the agent's key only: `list_spec_refinements`, `get_spec`, `propose_spec_refinement`.
 * A live org can hold other founders' requests: it never answers one that is not this spec's.
 */
export function fakePlanner(agent: AgentApi) {
  const send = async (path: string, body: unknown, what: string): Promise<Reply> => {
    const reply = await agent.post(path, body)
    if (reply.status !== 200) throw new Error(`${what}: hq answered ${replyText(reply)}`)
    return reply
  }
  return {
    async answer(spec: { id: string; slug: string }): Promise<{
      refinementId: string
      proposalId: string
      stepKey: string
    }> {
      const listed = await agent.get("/v1/spec-refinements?status=requested")
      if (listed.status !== 200) {
        throw new Error(`list_spec_refinements: hq answered ${replyText(listed)}`)
      }
      const refinements = (listed.json.refinements ?? []) as { id: string; specId: string }[]
      const refinement = refinements.find((refinement) => refinement.specId === spec.id)
      if (!refinement) {
        throw new Error(`no refinement request for this run's spec ${spec.slug}: nothing to answer`)
      }
      const read = await specOf(agent, spec.id)
      if (!read.readable || read.fields === null) {
        throw new Error("The spec cannot be read, so it cannot be refined.")
      }
      const { fields } = read
      if (fields.steps.length >= SPEC_MAX_STEPS) {
        throw new Error("The spec already has the most steps a spec may have.")
      }
      const taken = new Set(fields.steps.map((step) => step.key))
      let n = fields.steps.length + 1
      while (taken.has(`refine-${n}`)) n += 1
      const stepKey = `refine-${n}`
      const reply = await send(
        `/v1/spec-refinements/${refinement.id}/proposal`,
        {
          title: read.title,
          fields: {
            ...fields,
            steps: [
              ...fields.steps,
              { key: stepKey, text: "Address the refinement request", role: "builder" },
            ],
          },
          reason: "Deterministic fake refinement",
        },
        "propose_spec_refinement",
      )
      return { refinementId: refinement.id, proposalId: reply.json.proposalId as string, stepKey }
    },
  }
}

/** The file types of a design (hq's `DESIGN_EXTENSIONS`). */
export type DesignExtension = "svg" | "html" | "md"

/** What a read of a design says (the fields the journeys look at; no file bytes). */
export interface DesignFacts {
  id: string
  slug: string
  name: string
  path: string
  repo: string
  extension: DesignExtension
  status: { state: "drafting" | "in_review" | "accepted"; label: string; tone: string }
  openComments: number
  newestVersion: number | null
  versions: {
    number: number
    branch: string
    headSha: string
    summary: string
    hasContent: boolean
    pullRequest: {
      number: number
      url: string
      state: string
      mergedAt: string | null
      headSha: string | null
    } | null
    moved: boolean
    accepted: { by: string; at: string; headSha: string } | null
  }[]
  comments: {
    id: string
    number: number
    versionNumber: number
    anchor: { x: number; y: number } | null
    body: string
    author: "person" | "agent"
    state: "open" | "waiting_for_you" | "resolved"
    resolvedInVersion: number | null
    replies: { id: string; body: string; author: string; inVersion: number | null }[]
  }[]
  counts: { open: number; resolved: number }
}

/** One design (by id or slug) as a caller that may read sees it: 200 or an error naming why. */
export async function designOf(
  reader: { get: (path: string) => Promise<Reply> },
  ref: string,
): Promise<DesignFacts> {
  const reply = await reader.get(`/v1/designs/${ref}`)
  if (reply.status !== 200) {
    throw new Error(`reading design ${ref}: hq answered ${replyText(reply)}`)
  }
  return reply.json as unknown as DesignFacts
}

/** The signed-in founder's display name, which the design page prints after "Accepted by". */
export async function nameOf(reader: { get: (path: string) => Promise<Reply> }): Promise<string> {
  const session = await reader.get("/api/auth/get-session")
  const name = (session.json.user as { name?: string } | undefined)?.name
  if (!name) throw new Error("hq's get-session did not name the signed-in founder")
  return name
}

/** The branch prefix the agent's designs carry (FACTORY_BRANCH_PREFIX's default); hq has no setting. */
export const FAKE_BRANCH_PREFIX = "agent/"

const MARKUP_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}
/** A name is text, never markup. */
const escapeMarkup = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => MARKUP_ESCAPES[c] ?? c)

/**
 * The file for a design named `name`, in the markup its extension calls for: the agent's
 * `fakeDesignDrafter` output, inlined and escaped the same way (static markup, never a script).
 */
export function fakeDesignContent(name: string, extension: DesignExtension): string {
  const safe = escapeMarkup(name)
  if (extension === "svg") {
    return (
      // baseline:allow-next-line no-http-links the SVG namespace is an identifier, not a link
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800" width="1200" height="800">' +
      `<title>${safe}</title>` +
      '<rect width="1200" height="800" fill="#ffffff"/>' +
      `<text x="60" y="120" font-size="48" fill="#111111">${safe}</text>` +
      "</svg>"
    )
  }
  if (extension === "html") return `<html><body><h1>${safe}</h1></body></html>`
  return `# ${name.replace(/[\r\n]+/g, " ")}\n`
}

/** The design's file extension, from its path (`design/<slug>.<ext>`). */
function extensionOf(path: string): DesignExtension {
  const match = /\.(svg|html|md)$/.exec(path)
  if (!match?.[1]) throw new Error(`Not a design path: ${path}`)
  return match[1] as DesignExtension
}

/** Throws unless a repository is a synthetic one: the fakes never write for a real repository. */
function assertSyntheticRepo(repo: string): void {
  if (!repo.startsWith("acceptance/")) {
    throw new Error(
      `${repo} is not a synthetic repository (acceptance/...): the fake designer writes nothing for it`,
    )
  }
}

/** What the fake designer recorded: the design, the version and the pull request it opened. */
export interface FakeDesign {
  designId: string
  slug: string
  name: string
  repo: string
  extension: DesignExtension
  versionNumber: number
  branch: string
  /** The head hq holds for the version. */
  headSha: string
  /** The pull request's number (the version's own, on a repository that exists nowhere). */
  number: number
}

/**
 * The stand-in for the agent's design work: it answers THIS run's design (by id) the way the
 * agent's `fakeDesignDrafter` does, with the agent's key only (`list_design_requests`,
 * `record_design_version`, `record_design_pull_request` open, `reply_design_comment`). It records
 * the next version on `agent/design-<slug>-v<n>` with the file its design's extension calls for and
 * an open pull request, and answers every open comment as resolved in that version (a departure
 * from the drafter, whose last open comment asks the founder: with one comment the page could never
 * read "1 resolved"). A live org can hold other designs' requests: it never touches another's. It
 * refuses before any write when the design's repository is not synthetic.
 */
export function fakeDesigner(agent: AgentApi) {
  const send = async (path: string, body: unknown, what: string): Promise<Reply> => {
    const reply = await agent.post(path, body)
    if (reply.status !== 200) throw new Error(`${what}: hq answered ${replyText(reply)}`)
    return reply
  }

  /** `record_design_version`: the branch at a head, with the file and the summary. */
  const recordVersion = (design: FakeDesign, headSha: string) =>
    send(
      `/v1/designs/${design.designId}/versions`,
      {
        branch: design.branch,
        headSha,
        summary: `Fake draft of ${design.slug} v${design.versionNumber}`,
        content: fakeDesignContent(design.name, design.extension),
        branchPrefix: FAKE_BRANCH_PREFIX,
      },
      "record_design_version",
    )

  /** `record_design_pull_request`: the pull request is open at this head. */
  const recordPullRequest = (design: FakeDesign, headSha: string) =>
    send(
      "/v1/design-pull-requests",
      { branch: design.branch, number: design.number, state: "open", headSha },
      "record_design_pull_request",
    )

  return {
    /** The next version of a design that waits for the agent, its pull request, and the answers. */
    async draft(designId: string): Promise<FakeDesign> {
      const listed = await agent.get("/v1/design-requests")
      if (listed.status !== 200) {
        throw new Error(`list_design_requests: hq answered ${replyText(listed)}`)
      }
      const requests = (listed.json.designs ?? []) as {
        designId: string
        slug: string
        name: string
        path: string
        repo: string
        nextVersion: number
        openComments: { commentId: string; number: number }[]
      }[]
      const request = requests.find((request) => request.designId === designId)
      if (!request) throw new Error(`no design request for ${designId}: nothing to draft`)
      assertSyntheticRepo(request.repo)
      const n = request.nextVersion
      const design: FakeDesign = {
        designId,
        slug: request.slug,
        name: request.name,
        repo: request.repo,
        extension: extensionOf(request.path),
        versionNumber: n,
        branch: `${FAKE_BRANCH_PREFIX}design-${request.slug}-v${n}`,
        headSha: commitOf(`${request.repo}:${request.slug}:v${n}:head:1`),
        number: n,
      }
      await recordVersion(design, design.headSha)
      await recordPullRequest(design, design.headSha)
      for (const comment of request.openComments) {
        await send(
          `/v1/design-comments/${comment.commentId}/replies`,
          { body: `Fake reply to comment ${comment.number}`, inVersion: n, resolves: true },
          "reply_design_comment",
        )
      }
      return design
    },

    /** A push to the pull request: the event reports another head, which hq has not checked. */
    async push(design: FakeDesign): Promise<string> {
      const headSha = commitOf(`${design.headSha}:pushed`)
      await recordPullRequest(design, headSha)
      return headSha
    },

    /** The agent re-read the pull request at `headSha` and records the version there again. */
    async record(design: FakeDesign, headSha: string): Promise<FakeDesign> {
      await recordVersion(design, headSha)
      return { ...design, headSha }
    },
  }
}

/** What an intent journey keeps so its ending can stop what it made. */
export interface IntentRun {
  /** The spec's slug once the browser made it (null: it never did). */
  specSlug: string | null
  /** The proposal the fake planner made (null: it never did). */
  proposalId: string | null
  /** The goal's name, which carries the run's tag (null: the journey never got to name one). */
  goalName: string | null
}

/** The failure an ending raises: the journey's own error first, the cleanup's trouble beside it. */
function endingFirst(
  journeyError: { error: unknown } | null,
  problems: string[],
  what: string,
): { error: unknown } | null {
  const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
  if (problems.length === 0) return journeyError
  const left = new Error(`the journey left ${what} behind: ${problems.join("; ")}`)
  if (!journeyError) return { error: left }
  return {
    error: new AggregateError(
      [journeyError.error, left],
      `${messageOf(journeyError.error)} (and ${left.message})`,
      { cause: journeyError.error },
    ),
  }
}

/**
 * Ends the intent journey: stops the items the spec's steps became (through `endWork`, a founder's
 * decision), rejects the proposal it made if nobody decided it, drops its own goal, and names what
 * hq cannot take back: a refinement request still `requested` waits for an agent for good. The goal
 * (dropped) and the spec stay (hq has no delete). Call it after the journey's own try/catch, never from a `finally`.
 */
export async function endIntent(
  founder: Pick<FounderClient, "get" | "post">,
  run: IntentRun,
  journeyError: { error: unknown } | null,
): Promise<void> {
  const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
  const problems: string[] = []
  const itemIds: string[] = []
  if (run.specSlug !== null) {
    try {
      const spec = await specOf(founder, run.specSlug)
      for (const step of spec.steps) if (step.item) itemIds.push(step.item.id)
      if (spec.refinement?.status === "requested") {
        problems.push(
          "the refinement request is still requested: hq cannot cancel it, so it waits for an agent",
        )
      }
    } catch (error) {
      // A spec that was never made has nothing to stop.
      if (!/hq answered 404/.test(messageOf(error))) {
        problems.push(`reading the spec: ${messageOf(error)}`)
      }
    }
  }
  if (run.proposalId !== null) {
    try {
      const proposal = await proposalById(founder, run.proposalId)
      if (proposal?.status === "pending") {
        const rejected = await founder.post(`/v1/proposals/${run.proposalId}/decision`, {
          decision: "reject",
          note: "the acceptance run ended before it was decided",
        })
        if (rejected.status !== 200) problems.push(`rejecting the proposal: ${replyText(rejected)}`)
      }
    } catch (error) {
      problems.push(`checking the proposal: ${messageOf(error)}`)
    }
  }
  if (run.goalName !== null) {
    // The run's own goal, found by its name (it holds the run's tag): left active it would stay the
    // founders' default Intent view and count as an active goal for good, and hq has no delete.
    try {
      const listed = await founder.get("/v1/goals")
      // A list hq does not answer is a goal left active for good, never "no goal to drop".
      if (listed.status !== 200) {
        problems.push(`listing the goals: ${replyText(listed)}`)
      } else {
        const goals = (listed.json.goals ?? []) as { id: string; name: string; state: string }[]
        const goal = goals.find((goal) => goal.name === run.goalName)
        if (goal && goal.state !== "dropped") {
          const dropped = await founder.post(`/v1/goals/${goal.id}`, { state: "dropped" })
          if (dropped.status !== 200) problems.push(`dropping the goal: ${replyText(dropped)}`)
        }
      }
    } catch (error) {
      problems.push(`dropping the goal: ${messageOf(error)}`)
    }
  }
  const first = endingFirst(journeyError, problems, "intent state")
  await endWork(founder, itemIds, first)
}

/**
 * Ends the design journey: a design cannot be deleted or cancelled, so the ending only reads it and
 * names one that is not accepted (left drafting it sits in the agent's work list, left in review it
 * counts on the founders' Approvals badge). Call it after the journey's own try/catch.
 */
export async function endDesign(
  founder: Pick<FounderClient, "get" | "post">,
  designId: string | null,
  journeyError: { error: unknown } | null,
): Promise<void> {
  const problems: string[] = []
  if (designId !== null) {
    try {
      const design = await designOf(founder, designId)
      if (design.status.state !== "accepted") {
        problems.push(
          `design ${design.slug} is left "${design.status.label}": hq has no delete or cancel for a ` +
            "design, so it stays on the agent's work list or the founders' list until it is accepted",
        )
      }
    } catch (error) {
      problems.push(
        `checking the design: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  await endWork(founder, [], endingFirst(journeyError, problems, "a design"))
}

// ---------------------------------------------------------------------------------------------
// The Phase 7 journeys (tuning-sdlc-metrics, tuning-guardrail-revert, tuning-widening-needs-
// founder): the SDLC screen, and experiments on the Tuning and Approvals screens.
// ---------------------------------------------------------------------------------------------

/** A range of the SDLC screen. */
export type SdlcRangeName = "24h" | "7d" | "30d"

/** One metric tile as `get_sdlc` says it (the fields the journeys read). */
export interface SdlcTileFacts {
  id: string
  label: string
  state: "value" | "no_data" | "not_connected"
  value: number | null
  unit: string
  n: number | null
  lowSample: boolean
}

/** What `get_sdlc` says (the fields the journeys read). */
export interface SdlcFacts {
  range: SdlcRangeName
  groups: { id: string; title: string; tiles: SdlcTileFacts[] }[]
  series: { start: string; label: string; count: number }[]
  sources: { source: string; connected: boolean; items: number | null }[]
}

/** `get_sdlc` for a range, as a caller that may read sees it: 200 or an error naming why. */
export async function sdlcOf(
  reader: { get: (path: string) => Promise<Reply> },
  range: SdlcRangeName,
): Promise<SdlcFacts> {
  const reply = await reader.get(`/v1/sdlc?range=${range}`)
  if (reply.status !== 200)
    throw new Error(`reading the SDLC view: hq answered ${replyText(reply)}`)
  return reply.json as unknown as SdlcFacts
}

/** One metric of an SDLC read, by id: it fails naming the id when hq has no such tile. */
export function tileOf(view: SdlcFacts, id: string): SdlcTileFacts {
  const tile = view.groups.flatMap((group) => group.tiles).find((candidate) => candidate.id === id)
  if (!tile) throw new Error(`the SDLC view has no ${id} tile`)
  return tile
}

/** One experiment as `get_tuning` says it (the fields the journeys read). */
export interface ExperimentFacts {
  id: string
  number: number
  title: string
  status: string
  decision: string | null
  widening: boolean
  changeText: string
  expiresAt: string | null
  guardrails: { id: string; text: string; state: "within" | "watch" | "breached" | "no_data" }[]
}

/** The experiments of `get_tuning` (newest first, at most 100) and its guardrail limits. */
export interface TuningFacts {
  experiments: ExperimentFacts[]
  guardrails: Record<string, { kind: string; direction: string; limit: number }>
}

/** `get_tuning` as a caller that may read sees it: 200 or an error naming why. */
export async function tuningOf(reader: {
  get: (path: string) => Promise<Reply>
}): Promise<TuningFacts> {
  const reply = await reader.get("/v1/tuning")
  if (reply.status !== 200) throw new Error(`reading tuning: hq answered ${replyText(reply)}`)
  return reply.json as unknown as TuningFacts
}

/** The experiment with this title (the run's own: the title carries its tag), or a failure naming it. */
export async function experimentByTitle(
  reader: { get: (path: string) => Promise<Reply> },
  title: string,
): Promise<ExperimentFacts> {
  const found = (await tuningOf(reader)).experiments.filter((e) => e.title === title)
  if (found.length !== 1) {
    throw new Error(`hq lists ${found.length} experiments titled ${JSON.stringify(title)}, not 1`)
  }
  return found[0] as ExperimentFacts
}

/**
 * The title prefixes of the experiment journeys. Either journey's leftover trial holds the
 * `attempts.perDay` lock, so each journey reverts both before it reads the value it will restore.
 */
export const EXPERIMENT_PREFIXES: readonly string[] = [
  "Acceptance guardrail ",
  "Acceptance widening ",
]

/** The statuses in which an experiment holds its settings (the path lock and the open count). */
export const LIVE_EXPERIMENT = ["running", "awaiting_founder", "revert_failed"]

/**
 * `n` work items taken through to a merged pull request (`fakeAgent`: signal, investigation, fix
 * with an approving reviewer, then the pull request recorded `merged`), so each is in Deploy. The
 * items are named `Acceptance tuning <repo's name> <i>` and live on the run's synthetic repository.
 * They are in `agent.touched`, for `endWork`. Two attempts each.
 */
export async function seedMergedItems(
  agent: ReturnType<typeof fakeAgent>,
  n: number,
  repo: string = workRepo(),
): Promise<FakeWork[]> {
  const name = repo.slice(repo.indexOf("/") + 1)
  const works: FakeWork[] = []
  for (let i = 1; i <= n; i++) {
    const work = await agent.toReview({ repo, issue: i, title: `Acceptance tuning ${name} ${i}` })
    await agent.merge(work)
    works.push(work)
  }
  return works
}

/** What `run_experiment_sweep` answers. */
export interface SweepFacts {
  evaluated: number
  reverted: string[]
  kept: string[]
  awaitingFounder: string[]
  superseded: string[]
  revertFailed: string[]
  demoted: string[]
}

/** `run_experiment_sweep` as the agent's key: 200 and the lists, or a failure naming the status. */
export async function sweep(agent: AgentApi): Promise<SweepFacts> {
  const reply = await agent.post("/v1/experiments/sweep", {})
  if (reply.status !== 200) throw new Error(`the experiment sweep: hq answered ${replyText(reply)}`)
  return reply.json as unknown as SweepFacts
}

const leafOf = (root: unknown, path: string): unknown =>
  path
    .split(".")
    .reduce<unknown>(
      (at, key) =>
        at !== null && typeof at === "object" ? (at as Record<string, unknown>)[key] : undefined,
      root,
    )

/**
 * Cleanup for an experiment journey: saves `path` back to `value` as the founder (the policy's own
 * validation judges it like any save), but only when it moved: hq refuses an unchanged save with
 * BAD_REQUEST. It reads the stored version and uses it as `baseVersion`, so a co-founder's save in
 * the same instant answers CONFLICT and nothing is written over it. Throws on any refusal.
 */
export async function restorePolicy(
  founder: Pick<FounderClient, "get" | "post">,
  path: string,
  value: number | string,
  note = `acceptance: ${path} back to ${value}`,
): Promise<void> {
  const stored = await autonomyOf(founder)
  if (leafOf(stored.policy, path) === value) return
  const policy = structuredClone(stored.policy) as Record<string, unknown>
  const keys = path.split(".")
  const last = keys.pop() as string
  const parent = keys.reduce<unknown>(
    (at, key) => (at as Record<string, unknown>)[key],
    policy,
  ) as Record<string, unknown>
  parent[last] = value
  const saved = await founder.post("/v1/autonomy/policy", {
    baseVersion: stored.version,
    policy,
    note,
  })
  if (saved.status !== 200) {
    throw new Error(`restoring ${path} to ${value}: hq answered ${replyText(saved)}`)
  }
}

/**
 * Reverts every live experiment whose title starts with one of `prefixes`, as the founder, and
 * returns what went wrong (empty when nothing did). A journey calls it at its start, before it
 * reads the value it will restore (an earlier run that died leaves its trial holding the path),
 * and at its end.
 */
export async function revertLiveExperiments(
  founder: Pick<FounderClient, "get" | "post">,
  prefixes: string | readonly string[],
): Promise<string[]> {
  const wanted = typeof prefixes === "string" ? [prefixes] : prefixes
  const problems: string[] = []
  for (const e of (await tuningOf(founder)).experiments) {
    if (!wanted.some((prefix) => e.title.startsWith(prefix))) continue
    if (!LIVE_EXPERIMENT.includes(e.status)) continue
    const reverted = await founder.post(`/v1/experiments/${e.id}/decision`, { decision: "revert" })
    if (reverted.status !== 200) {
      problems.push(`reverting experiment ${e.id} (${e.status}) answered ${replyText(reverted)}`)
    }
  }
  return problems
}

/**
 * Ends an experiment journey: reverts the run's live experiments (titles starting with `prefix`),
 * puts `path` back to `value` if it moved, then stops the items (`endWork`) and raises what went
 * wrong with the journey's own error first. Each step is tried on its own. Call it after the
 * journey's own try/catch, never from a `finally`.
 */
export async function endTuning(
  founder: Pick<FounderClient, "get" | "post">,
  run: { prefix: string | readonly string[]; path: string; value: number | string },
  itemIds: readonly string[],
  journeyError: { error: unknown } | null,
): Promise<void> {
  const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
  const problems: string[] = []
  try {
    problems.push(...(await revertLiveExperiments(founder, run.prefix)))
  } catch (error) {
    problems.push(`reverting the run's experiments: ${messageOf(error)}`)
  }
  try {
    await restorePolicy(founder, run.path, run.value)
  } catch (error) {
    problems.push(messageOf(error))
  }
  const left =
    problems.length === 0
      ? null
      : new Error(`the journey left tuning state behind: ${problems.join("; ")}`)
  const first =
    journeyError && left
      ? {
          error: new AggregateError(
            [journeyError.error, left],
            `${messageOf(journeyError.error)} (and ${left.message})`,
            { cause: journeyError.error },
          ),
        }
      : (journeyError ?? (left ? { error: left } : null))
  await endWork(founder, itemIds, first)
}

/**
 * Fills the Tuning screen's "New experiment" form (open the screen first) and creates the
 * experiment: the setting and its new value, the default measure ("Human touches per item"), one
 * guardrail by its label, the window in items. A change that widens asks twice, so with `widening`
 * it presses "Create experiment" and then "Create widening experiment". It does not wait for the
 * card: the journey does.
 */
export async function createExperimentOnScreen(
  screen: Screen,
  spec: {
    title: string
    hypothesis: string
    path: string
    value: number
    guardrail: string
    items: number
    widening?: boolean
  },
): Promise<void> {
  await screen.getByRole("button", "New experiment").tap()
  const form = screen.getByRole("form", "New experiment")
  await form.getByLabel("Title").fill(spec.title)
  await form.getByLabel("Hypothesis").fill(spec.hypothesis)
  await form.getByLabel("Setting").selectOption(spec.path)
  await form.getByLabel("New value").fill(String(spec.value))
  await form.getByLabel(spec.guardrail).check()
  await form.getByLabel("Window size").fill(String(spec.items))
  await form.getByRole("button", "Create experiment").tap()
  if (spec.widening) await form.getByRole("button", "Create widening experiment").tap()
}
