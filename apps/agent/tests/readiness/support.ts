import { readFileSync } from "node:fs"
import type { mintScopedToken } from "#lib/github/lease.js"
import {
  contentsDirReply,
  contentsFileReply,
  createReadinessGitHub,
  type ReadinessGitHub,
  repoReply,
  workflowRunsReply,
} from "#lib/readiness/github.js"

/**
 * A fake GitHub REST API for the readiness probes, shaped by REAL replies.
 *
 * @remarks
 * `fixtures/real-replies.json` holds replies recorded read-only from jarod-lab/lab on 2026-11-25
 * (A8's shapes, A9's recording). Every reply this fake sends is built from one of them (its keys
 * are kept, only the values the test controls change) and then parsed by the SAME zod schema the
 * client uses, so the fake can neither add nor drop a key the real API does not. The probes run
 * over the real `createReadinessGitHub` on this fake's `fetch`: nothing between the probe and the
 * wire is faked.
 */
export const REAL = JSON.parse(
  readFileSync(new URL("./fixtures/real-replies.json", import.meta.url), "utf8"),
) as {
  contentsFile: Record<string, unknown>
  contentsDir: Record<string, unknown>[]
  workflowsDir: Record<string, unknown>[]
  workflowRuns: { total_count: number; workflow_runs: Record<string, unknown>[] }
  scheduleRuns: { total_count: number; workflow_runs: unknown[] }
  notFound: Record<string, unknown>
  repo: Record<string, unknown>
}

export const NOW = new Date("2026-11-25T12:00:00Z")
export const ago = (days: number, from: Date = NOW): string =>
  new Date(from.getTime() - days * 86_400_000).toISOString()

export interface FakeRun {
  at: string
  conclusion: string | null
  event?: string
  /** The branch the run was on; the default branch (main) when left out. */
  branch?: string
}

export interface RepoState {
  /** Path to text; a directory exists when a file lies under it. */
  files?: Record<string, string>
  /** Workflow file name to its runs, newest first. */
  runs?: Record<string, FakeRun[]>
  /** Every request answers this status (or throws, for "network"). */
  failAll?: number | "network"
  /** A request whose path contains the key answers this status (or throws). */
  failPaths?: Record<string, number | "network">
}

export interface Call {
  method: string
  /** The path and query, without the host. */
  url: string
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })

const errorReply = (status: number): Response =>
  json(
    { ...REAL.notFound, message: status === 404 ? "Not Found" : "Forbidden", status: `${status}` },
    status,
  )

const fileReply = (path: string, text: string) => {
  const name = path.split("/").at(-1) ?? path
  return contentsFileReply.parse({
    ...REAL.contentsFile,
    name,
    path,
    size: Buffer.byteLength(text),
    content: Buffer.from(text)
      .toString("base64")
      .replace(/(.{60})/g, "$1\n"),
  })
}

const entryReply = (dir: string, name: string, type: "file" | "dir") => ({
  ...(REAL.contentsDir[0] as Record<string, unknown>),
  name,
  path: dir === "" ? name : `${dir}/${name}`,
  type,
})

const runReply = (run: FakeRun, n: number) => ({
  ...(REAL.workflowRuns.workflow_runs[0] as Record<string, unknown>),
  id: 1_000 + n,
  event: run.event ?? "schedule",
  head_branch: run.branch ?? "main",
  status: "completed",
  conclusion: run.conclusion,
  created_at: run.at,
  run_started_at: run.at,
})

/** The URL a fetch was given, as text. */
export const urlOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url

export interface Fake {
  fetch: typeof fetch
  calls: Call[]
}

/** A `fetch` that answers the GitHub REST paths the readiness probes use, and records each call. */
export function restFake(state: RepoState, repo = "acme/widgets"): Fake {
  const files = state.files ?? {}
  const calls: Call[] = []
  const base = `/repos/${repo}`
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(urlOf(input))
    const method = init?.method ?? "GET"
    const path = decodeURIComponent(url.pathname).replace(/\/$/, "")
    calls.push({ method, url: `${url.pathname}${url.search}` })
    const fault =
      state.failAll ?? Object.entries(state.failPaths ?? {}).find(([k]) => path.includes(k))?.[1]
    if (fault === "network") {
      throw new TypeError("fetch failed")
    }
    if (typeof fault === "number") {
      return errorReply(fault)
    }
    if (method !== "GET") {
      return json({ message: "a probe wrote" }, 500)
    }
    if (path === base) {
      return json(repoReply.parse({ ...REAL.repo, full_name: repo, default_branch: "main" }))
    }
    if (path.startsWith(`${base}/contents/`)) {
      const wanted = path.slice(`${base}/contents/`.length)
      if (wanted in files) {
        return json(fileReply(wanted, files[wanted] ?? ""))
      }
      const children = new Map<string, "file" | "dir">()
      for (const file of Object.keys(files)) {
        if (file.startsWith(`${wanted}/`)) {
          const rest = file.slice(wanted.length + 1)
          const [head = ""] = rest.split("/")
          children.set(head, rest.includes("/") ? "dir" : "file")
        }
      }
      if (children.size > 0) {
        return json(
          contentsDirReply.parse(
            [...children].map(([name, type]) => entryReply(wanted, name, type)),
          ),
        )
      }
      return errorReply(404)
    }
    const runsMatch = path.match(new RegExp(`^${base}/actions/workflows/([^/]+)/runs$`))
    if (runsMatch) {
      const file = runsMatch[1] ?? ""
      const exists = file in (state.runs ?? {}) || `.github/workflows/${file}` in files
      if (!exists) {
        return errorReply(404)
      }
      const event = url.searchParams.get("event")
      const branch = url.searchParams.get("branch")
      const wanted = (state.runs?.[file] ?? []).filter(
        (r) =>
          (event === null || (r.event ?? "schedule") === event) &&
          (branch === null || (r.branch ?? "main") === branch),
      )
      const perPage = Number(url.searchParams.get("per_page") ?? "30")
      const shown = wanted.slice(0, perPage)
      return json(
        workflowRunsReply.parse({ total_count: wanted.length, workflow_runs: shown.map(runReply) }),
      )
    }
    return errorReply(404)
  }
  return { fetch: impl as typeof fetch, calls }
}

/** A mint that records how it was called and hands out a token that must never appear anywhere. */
export const TOKEN = "ghs_SECRET_PROBE_TOKEN_0123456789"
export function recordingMint(): { mint: typeof mintScopedToken; calls: unknown[][] } {
  const calls: unknown[][] = []
  const mint: typeof mintScopedToken = async (...args) => {
    calls.push(args)
    return TOKEN
  }
  return { mint, calls }
}

/** The real client over the fake REST API. */
export function ghOver(state: RepoState): { gh: ReadinessGitHub; fake: Fake; mints: unknown[][] } {
  const fake = restFake(state)
  const { mint, calls } = recordingMint()
  const gh = createReadinessGitHub({ fetch: fake.fetch, mint, repo: "acme/widgets" })
  return { gh, fake, mints: calls }
}

/** A manifest as text. */
export const manifest = (value: Record<string, unknown>): string => JSON.stringify(value)

/** Everything a fully set up repo has: every probe finds its mechanism. */
export const FULL_REPO = (now: Date = NOW): RepoState => ({
  files: {
    "package.json": manifest({
      name: "full",
      scripts: { test: "vitest", dev: "vite", seed: "node scripts/seed.mjs" },
      devDependencies: { "@sentry/vite-plugin": "^2.0.0" },
    }),
    "apps/app/package.json": manifest({
      name: "app",
      dependencies: { "@openfeature/web-sdk": "^1.0.0" },
    }),
    "packages/flags/package.json": manifest({ name: "@acme/flags" }),
    "scripts/seed-demo.mjs": "// seeds",
    "factory/readiness.json": JSON.stringify({
      journeys: [
        { id: "signup", name: "Sign up", tests: ["e2e/signup.spec.ts"] },
        { id: "checkout", name: "Checkout", tests: ["e2e/checkout.spec.ts"] },
      ],
      revert: { workflow: "revert.yml" },
    }),
    "e2e/signup.spec.ts": "// test",
    "e2e/checkout.spec.ts": "// test",
    ".github/workflows/e2e.yml":
      "on:\n  schedule:\n    - cron: '0 3 * * *'\njobs:\n  e2e:\n    steps:\n      - run: pnpm e2e\n",
    ".github/workflows/revert.yml":
      "on: workflow_dispatch\njobs:\n  revert:\n    steps:\n      - run: echo revert\n",
    ".github/workflows/release.yml":
      "on: push\njobs:\n  r:\n    steps:\n      - run: sentry-cli sourcemaps upload ./dist\n",
  },
  runs: {
    "e2e.yml": [{ at: ago(2, now), conclusion: "success", event: "schedule" }],
    "revert.yml": [{ at: ago(6, now), conclusion: "success", event: "workflow_dispatch" }],
  },
})
