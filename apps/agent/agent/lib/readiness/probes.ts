import {
  READINESS_CHECK_IDS,
  type ProbeStatus,
  type ReadinessCheckId,
  type ResultInput,
} from "../hq/client.js"
import { storable } from "../work/storable.js"
import { ReadinessGitHubError, ReadinessTokenError, type ReadinessGitHub } from "./github.js"

/**
 * The readiness probes: one function per check, each over the read-only {@link ReadinessGitHub}.
 *
 * @remarks
 * What a probe records is EVIDENCE about the repo, never an instruction and never authority: hq
 * only lets it clamp what an agent may do. So the rules here are the ones hq enforces, kept at the
 * one place every result passes ({@link finish}):
 *
 * - a probe never throws: a GitHub error is an `unknown` result carrying the status code;
 * - `missing` only for a mechanism the probe can PROVE absent ({@link PROBE_MAY_REPORT_MISSING}).
 *   Everywhere else "not found" is `partial` with {@link NOT_FOUND_DETAIL}, so a founder's
 *   attestation still counts (a fresh probe `missing` would override it for 7 days);
 * - `feature_flags`, `seeded_data` and `source_maps` never report `pass` (hq refuses it and would
 *   drop the whole batch);
 * - `preview_deploys`, `release_tracking` and `session_replay` are not probed: A8 recorded `attest`
 *   for each (no GitHub deployment exists for Vercel previews, and no Sentry or PostHog account),
 *   so they read `unknown` {@link NOT_PROBED_DETAIL};
 * - text is plain, one line, at most 300 characters, and evidence at most 10 items. Text taken from
 *   a repo (a dependency name, a file name) is capped data; file CONTENT is parsed, never echoed.
 */

export { READINESS_CHECK_IDS }
export type { ProbeStatus, ReadinessCheckId, ResultInput }

/** The checks whose mechanism a probe can prove absent. Every other "not found" is `partial`. */
export const PROBE_MAY_REPORT_MISSING: readonly ReadinessCheckId[] = [
  "one_command",
  "e2e_core_journeys",
  "revert_rollback",
]

/** hq refuses a probe's `pass` for these: no probe can fully prove them, a founder attests. */
export const PARTIAL_ONLY_CHECKS: readonly ReadinessCheckId[] = [
  "feature_flags",
  "seeded_data",
  "source_maps",
]

export const NOT_FOUND_DETAIL =
  "Not found by this probe; it may exist where this probe cannot look. Attest it if it does."
export const NOT_PROBED_DETAIL = "Not probed; attest it"

// The agent's copies of hq's caps (apps/hq/src/data/readiness.ts, policy/constants.ts); a test
// pins each against hq's own.
export const DETAIL_MAX_CHARS = 300
export const EVIDENCE_MAX_ITEMS = 10
export const EVIDENCE_ITEM_MAX_CHARS = 300
export const JOURNEYS_MAX = 50
export const JOURNEY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/

const DAY_MS = 86_400_000
const E2E_WINDOW_DAYS = 7
const REVERT_WINDOW_DAYS = 30
/** Reads per probe are bounded: a repo cannot make a probe fetch without end. */
const MAX_APP_MANIFESTS = 20
const MAX_WORKFLOW_FILES = 30
const MAX_SCHEDULED_WORKFLOWS = 3
const MAX_TEST_FILES_PER_JOURNEY = 20
const MAX_TEST_FILE_READS = 100

type Probe = (gh: ReadinessGitHub, repo: string, now: Date) => Promise<ResultInput>

// ---------------------------------------------------------------------------------------------
// Text and results
// ---------------------------------------------------------------------------------------------

// Control characters, line and paragraph separators, zero-width and bidirectional controls.
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu

/** One line of plain text, at most `max` characters, storable by hq. */
function plain(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : String(value)
  return storable(text.replace(UNPRINTABLE, " ").replace(/\s+/g, " ").trim(), max).trim()
}

/** Every result passes here: capped, plain, and inside the rules hq enforces. */
function finish(input: ResultInput): ResultInput {
  let status = input.status
  if (status === "pass" && PARTIAL_ONLY_CHECKS.includes(input.checkId)) {
    status = "partial"
  }
  if (status === "missing" && !PROBE_MAY_REPORT_MISSING.includes(input.checkId)) {
    status = "partial"
  }
  const detail = plain(input.detail, DETAIL_MAX_CHARS) || "No detail"
  const evidence = input.evidence
    .map((item) => plain(item, EVIDENCE_ITEM_MAX_CHARS))
    .filter((item) => item.length > 0)
    .slice(0, EVIDENCE_MAX_ITEMS)
  const out: ResultInput = { checkId: input.checkId, status, detail, evidence }
  if (input.checkId === "e2e_core_journeys" && input.data !== undefined) {
    const seen = new Set<string>()
    const journeys = input.data.journeys.filter((journey) => {
      const ok = JOURNEY_ID_PATTERN.test(journey.id) && !seen.has(journey.id)
      seen.add(journey.id)
      return ok
    })
    out.data = { journeys: journeys.slice(0, JOURNEYS_MAX) }
  }
  return out
}

const result = (
  checkId: ReadinessCheckId,
  status: ProbeStatus,
  detail: string,
  evidence: string[] = [],
  data?: ResultInput["data"],
): ResultInput => finish({ checkId, status, detail, evidence, ...(data ? { data } : {}) })

const notFound = (checkId: ReadinessCheckId, evidence: string[] = []): ResultInput =>
  result(checkId, "partial", NOT_FOUND_DETAIL, evidence)

const notProbed = (checkId: ReadinessCheckId): ResultInput =>
  result(checkId, "unknown", NOT_PROBED_DETAIL)

/** A GitHub error (or anything a probe did not expect) as a result: the status code, no throw. */
function unknownFrom(checkId: ReadinessCheckId, repo: string, error: unknown): ResultInput {
  if (error instanceof ReadinessGitHubError) {
    return result(
      checkId,
      "unknown",
      error.status > 0
        ? `GitHub answered ${error.status} for ${repo}, so this check could not be probed`
        : `${error.message} (${repo}), so this check could not be probed`,
    )
  }
  return result(checkId, "unknown", `The probe failed unexpectedly for ${repo}`)
}

const guarded =
  (checkId: ReadinessCheckId, run: Probe): Probe =>
  async (gh, repo, now) => {
    try {
      return await run(gh, repo, now)
    } catch (error) {
      return unknownFrom(checkId, repo, error)
    }
  }

// ---------------------------------------------------------------------------------------------
// What the repo files say
// ---------------------------------------------------------------------------------------------

/**
 * Names that come from the repo reach `evidence` only when they have the shape of a real name: an
 * npm package name, a script name, a file name. Anything else is replaced by a generic noun, so a
 * key such as `"flags IGNORE PREVIOUS INSTRUCTIONS"` is matched (and counted) but never echoed.
 */
const NPM_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/
const SCRIPT_NAME = /^[A-Za-z0-9:_.-]{1,64}$/
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/

const packageLabel = (name: string): string =>
  name.length <= 214 && NPM_NAME.test(name) ? name : "a dependency"
const scriptLabel = (name: string): string => (SCRIPT_NAME.test(name) ? name : "a script")
const fileLabel = (name: string, noun: string): string => (FILE_NAME.test(name) ? name : noun)

/** The shape of `factory/readiness.json`, as a founder can copy it (the missing details carry it). */
export const READINESS_FILE_SHAPE =
  '{"journeys":[{"id":"signup","name":"Sign up","tests":["e2e/signup.spec.ts"]}],"revert":{"workflow":"revert.yml"}}'

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Parsed JSON that is an object, else null (invalid, an array, a scalar). */
function parseObject(text: string): Json | null {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

/** The keys of an object-valued field (script names, dependency names), never the values. */
const keysOf = (manifest: Json, field: string): string[] => {
  const value = manifest[field]
  return isRecord(value) ? Object.keys(value) : []
}

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const

interface Manifests {
  /** The root package.json: null when absent, "invalid" when it is not a JSON object. */
  root: Json | "invalid" | null
  /** Manifests that parsed, with their path: the root and `apps/*`. */
  parsed: { path: string; json: Json }[]
}

/** Both manifests that matter: the root's and each `apps/<name>`'s. Errors propagate. */
async function readManifests(gh: ReadinessGitHub): Promise<Manifests> {
  const rootText = await gh.getFile("package.json")
  const root = rootText === null ? null : (parseObject(rootText) ?? "invalid")
  const parsed: Manifests["parsed"] = []
  if (isRecord(root)) {
    parsed.push({ path: "package.json", json: root })
  }
  const apps = (await gh.listDir("apps")).filter((name) => FILE_NAME.test(name))
  for (const name of apps.slice(0, MAX_APP_MANIFESTS)) {
    const path = `apps/${name}/package.json`
    const text = await gh.getFile(path)
    const json = text === null ? null : parseObject(text)
    if (json !== null) {
      parsed.push({ path, json })
    }
  }
  return { root, parsed }
}

const dependencyNames = (manifests: Manifests): { name: string; path: string }[] =>
  manifests.parsed.flatMap(({ path, json }) =>
    DEPENDENCY_FIELDS.flatMap((field) => keysOf(json, field)).map((name) => ({ name, path })),
  )

/** The workflow files under `.github/workflows`, with their text (a file that vanished is skipped). */
async function readWorkflows(gh: ReadinessGitHub): Promise<{ name: string; text: string }[]> {
  const names = (await gh.listDir(".github/workflows"))
    .filter((name) => /\.ya?ml$/i.test(name))
    .slice(0, MAX_WORKFLOW_FILES)
  const out: { name: string; text: string }[] = []
  for (const name of names) {
    const text = await gh.getFile(`.github/workflows/${name}`)
    if (text !== null) {
      out.push({ name, text })
    }
  }
  return out
}

/** The workflow text without its comment lines (a commented-out command is no command). */
const withoutComments = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n")

const hasScheduleTrigger = (text: string): boolean => /^[ \t]*schedule[ \t]*:/m.test(text)

const E2E_COMMAND = /e2e|playwright|cypress/i

/**
 * Whether a workflow's own steps run the e2e suite: a `run:` command (a one-line command or its
 * block scalar) or a `uses:` action that names it. A job name, an env key, an `if:`, a trailing
 * comment or a comment line is not a step. A heuristic: nothing here can tell that the suite hits
 * production, and the check stays `partial` when no scheduled run succeeded.
 */
export function runsE2eCommand(text: string): boolean {
  const lines = text.split("\n").map((line) => line.replace(/\s+#.*$/, ""))
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ""
    const step = line.match(/^(\s*)(?:-\s+)?(run|uses)\s*:\s*(.*)$/)
    if (!step) continue
    const [, indent = "", , rest = ""] = step
    if (/^[|>][+-]?\d*$/.test(rest.trim())) {
      // A block scalar: the more-indented lines after the header are the command.
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j] ?? ""
        if (next.trim() !== "" && next.length - next.trimStart().length <= indent.length) break
        if (!/^\s*#/.test(next) && E2E_COMMAND.test(next)) return true
      }
    } else if (E2E_COMMAND.test(rest)) {
      return true
    }
  }
  return false
}

/** `factory/readiness.json`: absent is null, unreadable is "invalid". */
async function readReadinessFile(gh: ReadinessGitHub): Promise<Json | "invalid" | null> {
  const text = await gh.getFile("factory/readiness.json")
  return text === null ? null : (parseObject(text) ?? "invalid")
}

/** A path inside the repo: no climbing, no absolute or empty segment, no backslash. */
const isRepoPath = (path: unknown): path is string =>
  typeof path === "string" &&
  path.length > 0 &&
  path.length <= 200 &&
  !path.includes("\\") &&
  !path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")

/** The first run in the window that succeeded, as its date. */
function successWithin(
  runs: { at: string; conclusion: string | null }[],
  now: Date,
  days: number,
): string | null {
  for (const run of runs) {
    const at = Date.parse(run.at)
    if (
      run.conclusion === "success" &&
      Number.isFinite(at) &&
      at >= now.getTime() - days * DAY_MS &&
      at <= now.getTime() + 3_600_000
    ) {
      return new Date(at).toISOString().slice(0, 10)
    }
  }
  return null
}

// ---------------------------------------------------------------------------------------------
// The probes
// ---------------------------------------------------------------------------------------------

/** `one_command`: the root manifest has a test command and a dev or start command. */
export const probeOneCommand: Probe = guarded("one_command", async (gh) => {
  const { root } = await readManifests(gh)
  if (root === null) {
    return notFound("one_command")
  }
  if (root === "invalid") {
    return result(
      "one_command",
      "partial",
      "package.json is there but is not a JSON object, so its scripts could not be read",
    )
  }
  const scripts = keysOf(root, "scripts")
  const test = scripts.includes("test")
  const run = scripts.includes("dev") || scripts.includes("start")
  const shown = [...new Set(scripts.slice(0, 20).map(scriptLabel))]
  const evidence = [`package.json scripts: ${shown.join(", ") || "none"}`]
  if (test && run) {
    return result(
      "one_command",
      "pass",
      "package.json has a test script and a dev or start script",
      evidence,
    )
  }
  if (test || run) {
    return result(
      "one_command",
      "partial",
      test
        ? "package.json has a test script but no dev or start script"
        : "package.json has a dev or start script but no test script",
      evidence,
    )
  }
  return result(
    "one_command",
    "missing",
    "package.json has neither a test script nor a dev or start script",
    evidence,
  )
})

/** `seeded_data`: a `scripts/seed*` file or a seed script in a manifest. Partial at most. */
export const probeSeededData: Probe = guarded("seeded_data", async (gh) => {
  const files = (await gh.listDir("scripts")).filter((name) => /^seed/i.test(name))
  const manifests = await readManifests(gh)
  const scripts = manifests.parsed.flatMap(({ path, json }) =>
    keysOf(json, "scripts")
      .filter((name) => /(^|[:_-])seed/i.test(name))
      .map((name) => `${path} script ${scriptLabel(name)}`),
  )
  if (files.length === 0 && scripts.length === 0) {
    return notFound("seeded_data")
  }
  return result(
    "seeded_data",
    "partial",
    "A seed script exists. That it gives every run the same data cannot be checked here; attest it.",
    [...files.map((name) => `scripts/${fileLabel(name, "a seed file")}`), ...scripts],
  )
})

const SENTRY_PACKAGE = /^@sentry\/(cli|.*(plugin|webpack|vite|rollup|esbuild|nextjs))|^sentry-cli$/i
const SENTRY_UPLOAD =
  /sentry-cli\s+(sourcemaps|releases\s+files\s+\S+\s+upload-sourcemaps)|upload-sourcemaps/i

/** `source_maps` by repo config: a Sentry plugin or sentry-cli sourcemaps. Partial at most. */
export const probeSourceMaps: Probe = guarded("source_maps", async (gh) => {
  const manifests = await readManifests(gh)
  const packages = dependencyNames(manifests)
    .filter(({ name }) => SENTRY_PACKAGE.test(name))
    .map(({ name, path }) => `${path} depends on ${packageLabel(name)}`)
  const scripts = manifests.parsed.flatMap(({ path, json }) => {
    const value = json.scripts
    return isRecord(value) &&
      Object.values(value).some(
        (command) => typeof command === "string" && SENTRY_UPLOAD.test(command),
      )
      ? [`${path} has a script that uploads source maps`]
      : []
  })
  const workflows = (await readWorkflows(gh))
    .filter(({ text }) => SENTRY_UPLOAD.test(withoutComments(text)))
    .map(
      ({ name }) =>
        `.github/workflows/${fileLabel(name, "a workflow file")} uploads source maps with sentry-cli`,
    )
  const found = [...packages, ...scripts, ...workflows]
  if (found.length === 0) {
    return notFound("source_maps")
  }
  return result(
    "source_maps",
    "partial",
    "Sentry source map configuration is in the repo. That the upload works is not verified here; attest it.",
    found,
  )
})

interface JourneyEntry {
  id: string
  tests: string[]
}

/** `e2e_core_journeys`: `factory/readiness.json` lists journeys; covered when every test file exists. */
export const probeE2eCoreJourneys: Probe = guarded("e2e_core_journeys", async (gh) => {
  const file = await readReadinessFile(gh)
  if (file === null) {
    return result(
      "e2e_core_journeys",
      "missing",
      `There is no factory/readiness.json, so no core journey is listed. Add one shaped ${READINESS_FILE_SHAPE}`,
    )
  }
  const listed = file === "invalid" ? null : file.journeys
  if (!Array.isArray(listed) || listed.length === 0) {
    return result(
      "e2e_core_journeys",
      "partial",
      file === "invalid"
        ? "factory/readiness.json is not a JSON object, so no journey could be read"
        : "factory/readiness.json lists no journeys",
    )
  }

  const accepted: JourneyEntry[] = []
  const ignored: string[] = []
  const seen = new Set<string>()
  for (const entry of listed) {
    const id = isRecord(entry) ? entry.id : undefined
    if (typeof id !== "string" || !JOURNEY_ID_PATTERN.test(id)) {
      ignored.push("ignored a journey whose id is not a lowercase slug (a-z, 0-9, -; 40 at most)")
    } else if (seen.has(id)) {
      ignored.push(`ignored a second journey with the id ${id}`)
    } else if (accepted.length >= JOURNEYS_MAX) {
      ignored.push(`ignored ${id}: more than ${JOURNEYS_MAX} journeys are listed`)
    } else {
      seen.add(id)
      const tests = isRecord(entry) && Array.isArray(entry.tests) ? entry.tests : []
      accepted.push({ id, tests: tests as string[] })
    }
  }

  let reads = 0
  const journeys: { id: string; covered: boolean }[] = []
  const evidence: string[] = []
  for (const journey of accepted) {
    const tests = journey.tests
    let present = 0
    for (const test of tests.slice(0, MAX_TEST_FILES_PER_JOURNEY)) {
      if (isRepoPath(test) && reads < MAX_TEST_FILE_READS) {
        reads += 1
        if ((await gh.getFile(test)) !== null) {
          present += 1
        }
      }
    }
    const covered =
      tests.length > 0 && tests.length <= MAX_TEST_FILES_PER_JOURNEY && present === tests.length
    journeys.push({ id: journey.id, covered })
    evidence.push(
      covered
        ? `${journey.id}: all ${tests.length} test files found`
        : `${journey.id}: ${present} of ${tests.length} test files found`,
    )
  }
  const covered = journeys.filter((journey) => journey.covered).length
  const everyCovered = journeys.length > 0 && covered === journeys.length && ignored.length === 0
  return result(
    "e2e_core_journeys",
    everyCovered ? "pass" : "partial",
    `${covered} of ${journeys.length} listed journeys have all their test files${ignored.length > 0 ? `; ${ignored.length} listed journeys were ignored` : ""}`,
    [...ignored, ...evidence],
    journeys.length > 0 ? { journeys } : undefined,
  )
})

/** `e2e_on_production`: a scheduled workflow running the e2e suite, with a success in 7 days. */
export const probeE2eOnProduction: Probe = guarded("e2e_on_production", async (gh, _repo, now) => {
  const scheduled = (await readWorkflows(gh)).filter(
    ({ text }) => hasScheduleTrigger(text) && runsE2eCommand(text),
  )
  if (scheduled.length === 0) {
    return notFound("e2e_on_production")
  }
  const evidence: string[] = []
  for (const { name } of scheduled.slice(0, MAX_SCHEDULED_WORKFLOWS)) {
    const success = successWithin(
      await gh.listWorkflowRuns(name, { event: "schedule" }),
      now,
      E2E_WINDOW_DAYS,
    )
    if (success !== null) {
      evidence.push(`${fileLabel(name, "a workflow")}: scheduled run succeeded on ${success}`)
      return result(
        "e2e_on_production",
        "pass",
        `A scheduled e2e workflow ran successfully in the last ${E2E_WINDOW_DAYS} days`,
        evidence,
      )
    }
    evidence.push(
      `${fileLabel(name, "a workflow")}: no successful scheduled run in the last ${E2E_WINDOW_DAYS} days`,
    )
  }
  return result(
    "e2e_on_production",
    "partial",
    `A scheduled e2e workflow exists but none ran successfully in the last ${E2E_WINDOW_DAYS} days`,
    evidence,
  )
})

/**
 * What counts as the revert workflow having RUN: started by a person, a schedule or a push to the
 * default branch. A `pull_request` run (a PR can add that trigger to the file) proves nothing.
 */
const REVERT_EVENTS = ["workflow_dispatch", "schedule", "push", "repository_dispatch"]

const WORKFLOW_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.ya?ml$/

/** `revert_rollback`: `factory/readiness.json` names a revert workflow that ran in the last 30 days. */
export const probeRevertRollback: Probe = guarded("revert_rollback", async (gh, _repo, now) => {
  const file = await readReadinessFile(gh)
  if (file === null) {
    return result(
      "revert_rollback",
      "missing",
      `There is no factory/readiness.json, so no revert workflow is named. Add one shaped ${READINESS_FILE_SHAPE}`,
    )
  }
  if (file === "invalid") {
    return result(
      "revert_rollback",
      "partial",
      "factory/readiness.json is not a JSON object, so no revert workflow could be read",
    )
  }
  const revert = file.revert
  const workflow = isRecord(revert) ? revert.workflow : undefined
  if (workflow === undefined) {
    return result(
      "revert_rollback",
      "missing",
      `factory/readiness.json names no revert workflow. Add "revert":{"workflow":"<file>.yml"}, a file in .github/workflows; the file is shaped ${READINESS_FILE_SHAPE}`,
    )
  }
  if (typeof workflow !== "string" || !WORKFLOW_FILE.test(workflow)) {
    return result(
      "revert_rollback",
      "partial",
      "revert.workflow in factory/readiness.json is not a plain workflow file name",
    )
  }
  if (!(await gh.listDir(".github/workflows")).includes(workflow)) {
    return result(
      "revert_rollback",
      "missing",
      `revert.workflow names ${workflow.slice(0, 60)}, which is not in .github/workflows. Add it or fix the name in factory/readiness.json, shaped ${READINESS_FILE_SHAPE}`,
    )
  }
  const branch = await gh.defaultBranch()
  const runs = (await gh.listWorkflowRuns(workflow, { branch })).filter(
    (run) => REVERT_EVENTS.includes(run.event) && run.branch === branch,
  )
  const success = successWithin(runs, now, REVERT_WINDOW_DAYS)
  return success === null
    ? result(
        "revert_rollback",
        "partial",
        `${workflow} exists but has no successful run in the last ${REVERT_WINDOW_DAYS} days`,
        [`${workflow}: no successful run in the last ${REVERT_WINDOW_DAYS} days`],
      )
    : result(
        "revert_rollback",
        "pass",
        `${workflow} ran successfully in the last ${REVERT_WINDOW_DAYS} days`,
        [`${workflow}: succeeded on ${success}`],
      )
})

const FLAG_SDK = /flags|openfeature|launchdarkly|growthbook|unleash|statsig|@vercel\/edge-config/i

/** `feature_flags`: `packages/flags` or a flag SDK in a manifest. Partial at most. */
export const probeFeatureFlags: Probe = guarded("feature_flags", async (gh) => {
  const hasPackage = (await gh.listDir("packages/flags")).length > 0
  const sdks = dependencyNames(await readManifests(gh))
    .filter(({ name }) => FLAG_SDK.test(name))
    .map(({ name, path }) => `${path} depends on ${packageLabel(name)}`)
  if (!hasPackage && sdks.length === 0) {
    return notFound("feature_flags")
  }
  return result(
    "feature_flags",
    "partial",
    "A flag package or SDK is in the repo. That new flags default to off cannot be checked here; attest it.",
    [...(hasPackage ? ["packages/flags exists"] : []), ...sdks],
  )
})

// ---------------------------------------------------------------------------------------------
// All of them
// ---------------------------------------------------------------------------------------------

/** Answers each distinct read once: four probes read the manifests, two read the workflows. */
function memoized(gh: ReadinessGitHub, onTokenFailure: () => void): ReadinessGitHub {
  const cache = new Map<string, Promise<unknown>>()
  const once = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key)
    if (hit !== undefined) {
      return hit as Promise<T>
    }
    const pending = load()
    pending.catch((error: unknown) => {
      if (error instanceof ReadinessTokenError) {
        onTokenFailure()
      }
    })
    cache.set(key, pending)
    return pending
  }
  return {
    getFile: (path) => once(`file:${path}`, () => gh.getFile(path)),
    listDir: (path) => once(`dir:${path}`, () => gh.listDir(path)),
    defaultBranch: () => once("branch", () => gh.defaultBranch()),
    listWorkflowRuns: (file, filter) =>
      once(`runs:${file}:${filter?.event ?? ""}:${filter?.branch ?? ""}`, () =>
        gh.listWorkflowRuns(file, filter),
      ),
  }
}

const PROBES: Partial<Record<ReadinessCheckId, Probe>> = {
  seeded_data: probeSeededData,
  one_command: probeOneCommand,
  source_maps: probeSourceMaps,
  e2e_core_journeys: probeE2eCoreJourneys,
  e2e_on_production: probeE2eOnProduction,
  feature_flags: probeFeatureFlags,
  revert_rollback: probeRevertRollback,
}

export interface ProbeRun {
  /** One result per check, in hq's order. */
  results: ResultInput[]
  /**
   * The GitHub token could not be minted: every probed result is then `unknown` for a reason that
   * is the factory's, not the repo's, so a caller records none of them.
   */
  tokenFailed: boolean
}

/**
 * One result per check, in hq's order: the seven probes, and `unknown` "Not probed; attest it" for
 * the three A8 recorded as `attest`. Never throws.
 */
export async function probeRepo(gh: ReadinessGitHub, repo: string, now: Date): Promise<ProbeRun> {
  let tokenFailed = false
  const reads = memoized(gh, () => {
    tokenFailed = true
  })
  const results: ResultInput[] = []
  for (const checkId of READINESS_CHECK_IDS) {
    const probe = PROBES[checkId]
    results.push(probe === undefined ? notProbed(checkId) : await probe(reads, repo, now))
  }
  return { results, tokenFailed }
}

/** {@link probeRepo}'s results alone. */
export async function probeAll(
  gh: ReadinessGitHub,
  repo: string,
  now: Date,
): Promise<ResultInput[]> {
  return (await probeRepo(gh, repo, now)).results
}
