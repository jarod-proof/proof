import { z } from "zod"
import { PolicyRefusal } from "../policy/gate.js"
import { pushPathRefusal } from "../policy/paths.js"
import type { MintDependencies, mintScopedToken } from "./lease.js"

/**
 * The check an implementer's push meets from OUTSIDE the sandbox.
 *
 * @remarks
 * The in-sandbox `git diff` (`runPush`, layer 1) is advisory: the model controls that sandbox, its
 * refs, remotes and alternates. This is the control. The runtime process reads GitHub over REST (no
 * `sandbox.run`, so nothing in the sandbox's `.git` is read), before the push lease is minted and
 * again after, and for every ref that MOVED while the lease was open it asks GitHub's compare API
 * for the diff against the default branch:
 *
 * - a head whose diff carries a refused path (`pushPathRefusal`: workflow files, build-loaded env
 *   files; a rename's previous path too) is deleted and fails the attempt;
 * - a new or moved `v*` tag is deleted (`release.yml` runs on `v*` tags with the publish token);
 * - a moved default branch and a failed lease reset are findings that delete nothing (a failed
 *   reset leaves the credential on the sandbox until the installation token expires, GitHub
 *   documents one hour);
 * - a compare that errors, times out or lists as many files as GitHub caps it at (300, page one
 *   only, measured on org A at A0) cannot prove the diff clean: the named branch is deleted, any
 *   other moved branch is left and named in the alert;
 * - a head that moved with clean paths (another session's, a human's, Dependabot's) is NEVER
 *   deleted for having moved, and a ref that disappeared is notify-only.
 *
 * What it does not do is stop a push. What limits the window between GitHub accepting the push and
 * the delete is the A0 record of the repositories' workflows (no `push` trigger on an `agent/*`
 * branch, no `repository_dispatch`, `GITHUB_TOKEN` read-only on GitHub-hosted runners, no
 * `uses: ./`), GitHub's protection of the default branch and of tags against the App's token, and
 * the push token's scope. A GitHub path ruleset for `agent/*` is impossible on public repositories.
 */

/** What GitHub's compare lists at most: 300 files, on page one only (A0 K14c, measured). */
export const COMPARE_FILE_CAP = 300

/**
 * The message `endLease` (`lease.ts`) throws when the credential could not be taken off the
 * sandbox's network policy: a plain `Error` with no class and no marker, so it is recognised by this
 * text. `tests/github/push-check.test.ts` drives the real `runGitPush` and fails if the two differ.
 * Because `withLease` runs `endLease` in a `finally`, this error REPLACES the push's own result or
 * error, which is why the refs are compared regardless.
 */
export const LEASE_RESET_MESSAGE =
  "The command finished, but its GitHub credential could not be taken off the sandbox's network policy."

export interface PushCheckGitHub {
  defaultBranch(): Promise<string>
  /** Every head and tag with its sha (every page; throws when a page fails). */
  listRefs(): Promise<{ heads: Record<string, string>; tags: Record<string, string> }>
  branchTip(branch: string): Promise<string>
  compareFiles(
    base: string,
    headSha: string,
  ): Promise<{ files: { filename: string; previousFilename: string | null }[]; fileCap: number }>
  deleteRef(ref: { kind: "heads" | "tags"; name: string }): Promise<void>
}

interface Logger {
  error(message: unknown, ...details: unknown[]): void
  warn(message: unknown, ...details: unknown[]): void
}

export interface PushCheckDeps {
  gh: PushCheckGitHub
  repo: string
  /** The branch the push names. */
  branch: string
  /** `FACTORY_ALLOW_WORKFLOW_CHANGES`: lifts `.github/**` and `.github`, never an env path. */
  allowWorkflowChanges: boolean
  notify(event: "guardrail_tripped", detail: string): Promise<void>
  /** Finishes the session's fix `failed` (`failSessionFix`); false when hq could not be reached. */
  failAttempt(message: string): Promise<boolean>
  /** Stops the station's sandbox (the real handle's `stop()`); absent when the handle has none. */
  stopSandbox?: () => Promise<void>
  log: Logger
}

type Refs = { heads: Record<string, string>; tags: Record<string, string> }

const WINDOW =
  "the credential may stay attached until the installation token expires (GitHub documents one hour)"

const quiet = async (run: () => Promise<unknown>): Promise<void> => {
  try {
    await run()
  } catch {
    // A notifier or a logger that fails must not change the outcome of the check.
  }
}

/**
 * Runs `push` and checks, from GitHub, every ref that moved while it ran. See the module comment.
 *
 * @returns The push's own result when nothing is wrong; a thrown push error is rethrown as it was.
 * @throws `PolicyRefusal` on any finding (which wins over an error the push threw), and when the refs
 * cannot be read before the push (nothing was pushed then).
 */
export async function guardPushedBranch<T extends { readonly exitCode: number }>(
  deps: PushCheckDeps,
  push: () => Promise<T>,
): Promise<T> {
  const { gh, branch, log } = deps
  let defaultBranch: string
  let before: Refs
  try {
    defaultBranch = await gh.defaultBranch()
    before = await gh.listRefs()
  } catch (error) {
    quietLog(() => log.error("policy: the refs could not be read before the push", error))
    throw new PolicyRefusal(
      "GitHub could not be read before the push, so nothing was pushed (the check from outside has no baseline); stop and say so",
    )
  }

  let result: T | undefined
  let pushError: unknown
  let threw = false
  try {
    result = await push()
  } catch (error) {
    threw = true
    pushError = error
  }

  const findings: string[] = []
  const notes: string[] = []
  const pushSucceeded = !threw && result !== undefined && result.exitCode === 0

  if (threw && pushError instanceof Error && pushError.message === LEASE_RESET_MESSAGE) {
    let stop: string
    if (deps.stopSandbox === undefined) {
      stop = "there was no stop to call on the sandbox handle"
    } else {
      try {
        await deps.stopSandbox()
        stop =
          "the sandbox was stopped (a stop releases its compute; it is not shown to end a leftover process or to revoke the credential)"
      } catch {
        stop = "the sandbox stop failed"
      }
    }
    findings.push(
      `the push finished but its GitHub credential could not be taken off the sandbox: ${WINDOW}; ${stop}`,
    )
  }

  let after: Refs | null = null
  try {
    after = await gh.listRefs()
  } catch {
    findings.push("the refs could not be read after the push, so what it moved cannot be checked")
  }
  let tip: string | null = null
  try {
    tip = await gh.branchTip(branch)
  } catch {
    if (pushSucceeded) {
      findings.push(`the pushed branch ${branch} could not be read back from GitHub`)
    }
  }

  const deleteNamed = async (what: { kind: "heads" | "tags"; name: string }): Promise<boolean> => {
    try {
      await gh.deleteRef(what)
      return true
    } catch (error) {
      quietLog(() => log.error(`policy: the delete of ${what.kind}/${what.name} failed`, error))
      return false
    }
  }

  if (after !== null) {
    if ((after.heads[defaultBranch] ?? null) !== (before.heads[defaultBranch] ?? null)) {
      findings.push(
        `the default branch ${defaultBranch} moved from ${before.heads[defaultBranch] ?? "nothing"} to ${after.heads[defaultBranch] ?? "nothing"} during the push (nothing was deleted; GitHub's protection of it is what stops a change)`,
      )
    }
    const moved: { name: string; shas: string[] }[] = []
    const names = new Set(Object.keys(after.heads))
    if (tip !== null) names.add(branch)
    for (const name of [...names].sort((a, b) =>
      a === branch ? -1 : b === branch ? 1 : a < b ? -1 : 1,
    )) {
      if (name === defaultBranch) continue
      const shas = [
        ...new Set([after.heads[name], name === branch ? (tip ?? undefined) : undefined]),
      ].filter((sha): sha is string => sha !== undefined)
      if (shas.some((sha) => sha !== before.heads[name])) {
        moved.push({ name, shas })
      }
    }
    for (const { name, shas } of moved) {
      let refused: string | null = null
      let unverifiable: string | null = null
      for (const sha of shas) {
        try {
          const compared = await gh.compareFiles(defaultBranch, sha)
          if (compared.files.length >= compared.fileCap) {
            unverifiable = `its compare lists ${compared.files.length} files, GitHub's cap of ${compared.fileCap}, so the whole diff cannot be seen`
            continue
          }
          const paths = compared.files.flatMap((f) =>
            f.previousFilename === null ? [f.filename] : [f.filename, f.previousFilename],
          )
          refused = pushPathRefusal(paths, deps.allowWorkflowChanges)
        } catch (error) {
          unverifiable = `its diff could not be read (${error instanceof Error ? error.message : "an error"})`
        }
        if (refused !== null) break
      }
      if (refused !== null) {
        const gone = await deleteNamed({ kind: "heads", name })
        findings.push(
          `branch ${name} was pushed with a refused path (${refused}); ${gone ? "the branch was deleted" : "the delete failed: the branch remains"}`,
        )
      } else if (unverifiable !== null) {
        if (name === branch) {
          const gone = await deleteNamed({ kind: "heads", name })
          findings.push(
            `branch ${name} cannot be proven clean (${unverifiable}); ${gone ? "the branch was deleted" : "the delete failed: the branch remains"}`,
          )
        } else {
          findings.push(
            `branch ${name} moved during the push and cannot be verified (${unverifiable}); it was left in place for a founder to look at`,
          )
        }
      }
    }
    for (const name of Object.keys(after.tags)) {
      if (name.startsWith("v") && (before.tags[name] ?? null) !== after.tags[name]) {
        const gone = await deleteNamed({ kind: "tags", name })
        findings.push(
          `tag ${name} was created or moved during the push (a v* tag runs the release workflow); ${gone ? "the tag was deleted" : "the delete failed: the tag remains"}`,
        )
      }
    }
    for (const name of Object.keys(before.heads)) {
      if (name !== defaultBranch && after.heads[name] === undefined) {
        notes.push(`branch ${name} disappeared during the push`)
      }
    }
    for (const name of Object.keys(before.tags)) {
      if (after.tags[name] === undefined) {
        notes.push(`tag ${name} disappeared during the push`)
      }
    }
  } else if (pushSucceeded || threw) {
    // Nothing can be proven about the named branch: take it down if it exists.
    if (tip !== null) {
      const gone = await deleteNamed({ kind: "heads", name: branch })
      findings.push(
        `branch ${branch} could not be checked; ${gone ? "the branch was deleted" : "the delete failed: the branch remains"}`,
      )
    }
  }

  if (findings.length === 0) {
    if (notes.length > 0) {
      await quiet(() => deps.notify("guardrail_tripped", `${deps.repo}: ${notes.join("; ")}`))
    }
    if (threw) {
      throw pushError
    }
    return result as T
  }

  if (threw) {
    quietLog(() =>
      log.warn(
        "policy: the push itself also failed",
        pushError instanceof Error ? pushError.message : String(pushError),
      ),
    )
  }
  const summary = [...findings, ...notes].join("; ")
  quietLog(() => log.error("policy: the push check found a problem", summary))
  await quiet(() => deps.notify("guardrail_tripped", `${deps.repo} ${branch}: ${summary}`))
  let failed = false
  try {
    failed = await deps.failAttempt(`The push check refused the push: ${findings.join("; ")}`)
  } catch {
    failed = false
  }
  if (!failed) {
    quietLog(() =>
      log.error(
        "policy: the attempt could not be marked failed (hq did not answer); the next push is checked again",
      ),
    )
  }
  throw new PolicyRefusal(
    `${findings.join("; ")}; the push is refused and the attempt is failed; stop and say so`,
  )
}

const quietLog = (run: () => void): void => {
  try {
    run()
  } catch {
    // Never let a logger change what the check decided.
  }
}

// ---------------------------------------------------------------------------------------------
// GitHub, over REST, from the runtime process. No sandbox is reachable from here.
// ---------------------------------------------------------------------------------------------

export interface PushCheckGitHubDeps {
  fetch: typeof fetch
  mint: typeof mintScopedToken
  repo: string
  /** The lease's own minting seams (the test suite's; unset in the app). */
  mintDependencies?: MintDependencies
}

const refList = z.array(z.object({ ref: z.string(), object: z.object({ sha: z.string() }) }))
const REQUEST_TIMEOUT_MS = 15_000
const PAGE_SIZE = 100
const MAX_PAGES = 50

/** Each segment of a ref or branch name, percent-encoded, with the slashes kept. */
const encodePath = (name: string): string => name.split("/").map(encodeURIComponent).join("/")

/**
 * The real {@link PushCheckGitHub}: GitHub's REST API with installation tokens minted outside any
 * lease, `strict` (never wider than the scope): `repo-read` for the reads and `repo-push` for the
 * delete, the one write the check makes.
 */
export function createPushCheckGitHub(deps: PushCheckGitHubDeps): PushCheckGitHub {
  const base = `/repos/${deps.repo}`
  const call = async (
    method: "GET" | "DELETE",
    path: string,
    scope: "repo-read" | "repo-push",
  ): Promise<unknown> => {
    const token = await deps.mint(scope, deps.mintDependencies ?? {}, { strict: true })
    const response = await deps.fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "factory-push-check",
        "x-github-api-version": "2022-11-28",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) {
      throw new Error(`GitHub answered ${response.status} to ${method} ${path.split("?")[0]}`)
    }
    if (method === "DELETE") {
      return undefined
    }
    try {
      return await response.json()
    } catch {
      throw new Error(`GitHub's answer to ${path.split("?")[0]} was not JSON`)
    }
  }
  const pages = async (kind: "heads" | "tags"): Promise<Record<string, string>> => {
    const out: Record<string, string> = {}
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const body = refList.parse(
        await call(
          "GET",
          `${base}/git/matching-refs/${kind}/?per_page=${PAGE_SIZE}&page=${page}`,
          "repo-read",
        ),
      )
      for (const entry of body) {
        out[entry.ref.replace(`refs/${kind}/`, "")] = entry.object.sha
      }
      if (body.length < PAGE_SIZE) {
        return out
      }
    }
    throw new Error(
      `more than ${MAX_PAGES * PAGE_SIZE} ${kind} refs: the list cannot be read whole`,
    )
  }
  return {
    defaultBranch: async () =>
      z.object({ default_branch: z.string().min(1) }).parse(await call("GET", base, "repo-read"))
        .default_branch,
    listRefs: async () => ({ heads: await pages("heads"), tags: await pages("tags") }),
    branchTip: async (branch) =>
      z
        .object({ object: z.object({ sha: z.string() }) })
        .parse(await call("GET", `${base}/git/ref/heads/${encodePath(branch)}`, "repo-read")).object
        .sha,
    compareFiles: async (baseBranch, headSha) => {
      const body = z
        .object({
          files: z.array(
            z.object({ filename: z.string(), previous_filename: z.string().optional() }),
          ),
        })
        .parse(
          await call(
            "GET",
            `${base}/compare/${encodePath(baseBranch)}...${encodeURIComponent(headSha)}`,
            "repo-read",
          ),
        )
      return {
        files: body.files.map((f) => ({
          filename: f.filename,
          previousFilename: f.previous_filename ?? null,
        })),
        fileCap: COMPARE_FILE_CAP,
      }
    },
    deleteRef: async ({ kind, name }) => {
      await call("DELETE", `${base}/git/refs/${kind}/${encodePath(name)}`, "repo-push")
    },
  }
}
