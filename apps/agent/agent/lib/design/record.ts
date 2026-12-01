import { FACTORY_BRANCH_PREFIX, FACTORY_REPO } from "../constants.js"
import type { HqClient } from "../hq/client.js"
import type { DesignGitHub } from "./github.js"
import {
  DESIGN_CONTENT_MAX_BYTES,
  designFilesOnly,
  designPath,
  ownDesignPr,
  parseDesignRef,
} from "./ref.js"

/**
 * The one path by which a design draft is recorded in hq: after the pull request's real files are
 * re-read from GitHub.
 *
 * @remarks
 * The model supplies a design id, the number of the pull request the orchestrator opened and a
 * summary: nothing else. The branch, the head, the changed files and the file's bytes all come
 * from GitHub at that head, and what a model says about them is never read. In order:
 *
 * 0. `hq.getDesign` gives the design's slug, extension and repository (an hq refusal ends it, and
 *    GitHub is never called). It is looked up by id so a design a push already moved to `in_review`
 *    can be recorded again, which the list of designs still being drafted could not find.
 * 1. `getPull`: the pull request must be open and pass `ownDesignPr` (the same repository as head
 *    and base and as the factory, a ref that is `isDesignRef` for THIS design's slug, an author
 *    that is the App's own login or a trusted person), with `botLogin` the App's own login.
 * 2. It changes exactly one file, `design/<slug>.<ext>`, added or modified, no rename.
 * 3. That file at the head sha. Over the byte cap, or too big as JSON, or holding a NUL byte: the
 *    version is recorded with no snapshot (`content: null`), not refused.
 * 4. `getPull` again: a head that moved records nothing.
 * 5. `recordDesignVersion` with the configured branch prefix (hq refuses any branch without it),
 *    then `recordDesignPullRequest` with the head GitHub reports AFTER the record: `recordVersion`
 *    sets the pull request's head unconditionally, so a push that landed while hq was answering
 *    would otherwise be overwritten by this slower record. A head that moved past the recorded
 *    version is recorded as the pull request's head and the answer is a refusal (the version is not
 *    acceptable until it is recorded again at the new head).
 *
 * It never throws. It records, and decides nothing: no person is named in either hq call, and the
 * agent's key cannot accept anything.
 */

export type RecordDesignDraftResult =
  | { ok: true; versionNumber: number }
  | { ok: false; reason: string }

export interface RecordDesignDraftInput {
  hq: HqClient
  github: DesignGitHub
  /** The App's own login (`appBotLogin()`), never a persona or mention name. */
  botLogin: string
  /** The design's id (or slug): everything else about it comes from hq. */
  designId: string
  pullNumber: number
  summary: string
  /** The run this turn belongs to. hq's record operations take none; kept for the caller's log. */
  runId?: string
  /** `owner/name`; the factory repository unless a test says otherwise. */
  repo?: string
  /** The factory's branch prefix; `FACTORY_BRANCH_PREFIX` unless a test says otherwise. */
  prefix?: string
}

/** hq refuses a version summary over this many characters. */
const SUMMARY_MAX = 2000

/**
 * The largest body (in JSON bytes) a snapshot may make: hq's request limit is 1 MiB, and the file
 * is quoted. Over it the version is recorded without its snapshot rather than refused whole.
 */
const CONTENT_JSON_MAX_BYTES = 900_000

const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason })

/** What a failure says: an Error's message, capped (hq's and GitHub's carry no secret). */
const reasonOf = (error: unknown): string =>
  error instanceof Error && error.message !== ""
    ? error.message.slice(0, 300)
    : "an unexpected error"

/** The text to store with the version, or null for no snapshot. */
function snapshot(file: { text: string; bytes: number }): string | null {
  if (file.bytes > DESIGN_CONTENT_MAX_BYTES) return null
  // The text must be the whole file: a reply with no content for a file GitHub says has bytes (or
  // any text that is not that many bytes) is never stored as if it were the file, an empty string
  // least of all.
  if (Buffer.byteLength(file.text, "utf8") !== file.bytes) return null
  // hq refuses a NUL byte, and a refusal would fail the whole record over a file it cannot show.
  if (file.text.includes("\u0000")) return null
  if (Buffer.byteLength(JSON.stringify(file.text), "utf8") > CONTENT_JSON_MAX_BYTES) return null
  return file.text
}

export async function recordDesignDraft(
  input: RecordDesignDraftInput,
): Promise<RecordDesignDraftResult> {
  try {
    return await record(input)
  } catch (error) {
    return fail(reasonOf(error))
  }
}

async function record(input: RecordDesignDraftInput): Promise<RecordDesignDraftResult> {
  const { hq, github, botLogin, pullNumber } = input
  const repo = input.repo ?? FACTORY_REPO
  const prefix = input.prefix ?? FACTORY_BRANCH_PREFIX
  const summary = typeof input.summary === "string" ? input.summary.trim() : ""
  if (typeof input.designId !== "string" || input.designId === "") {
    return fail("A design id is needed.")
  }
  if (!Number.isInteger(pullNumber) || pullNumber < 1) {
    return fail("The pull request number must be a positive whole number.")
  }
  if (summary === "" || summary.length > SUMMARY_MAX) {
    return fail(`The summary must be 1 to ${SUMMARY_MAX} characters.`)
  }
  if (typeof botLogin !== "string" || botLogin === "") {
    return fail("The App's own login is not known, so the pull request's author cannot be checked.")
  }

  // 0. The design, from hq: its slug, extension and repository are never the model's.
  const design = await hq.getDesign(input.designId)
  if (design.repo.toLowerCase() !== repo.toLowerCase()) {
    return fail(`The design is for ${design.repo}, not the factory repository.`)
  }
  const path = designPath(design.slug, design.extension)

  // 1. The pull request, as GitHub reports it.
  const pull = await github.getPull(pullNumber)
  if (pull.state !== "open") return fail(`Pull request ${pullNumber} is not open.`)
  if (!ownDesignPr(pull, { repo, prefix, botLogin })) {
    return fail(
      `Pull request ${pullNumber} is not this factory's own design pull request: it must come ` +
        "from this repository, on a design branch, by the App or a trusted person.",
    )
  }
  const named = parseDesignRef(pull.headRef, prefix)
  if (named?.slug !== design.slug) {
    return fail(`Pull request ${pullNumber} is not on a branch for the design ${design.slug}.`)
  }

  // 2. Exactly one changed file, the design's own.
  if (pull.changedFiles !== 1) {
    return fail(`Pull request ${pullNumber} must change exactly one file, ${path}.`)
  }
  if (!designFilesOnly(await github.listPullFiles(pullNumber), design.slug, design.extension)) {
    return fail(`Pull request ${pullNumber} must add or modify only the file ${path}.`)
  }

  // 3. The file at the head.
  const file = await github.getFileText(path, pull.headSha)
  if (file === null) return fail(`The file ${path} was not found at the pull request's head.`)

  // 4. The head must not have moved while it was being checked.
  const again = await github.getPull(pullNumber)
  if (again.state !== "open" || again.headSha !== pull.headSha || again.headRef !== pull.headRef) {
    return fail("The pull request's head moved while it was being checked. Nothing was recorded.")
  }

  // 5. Record, with the configured prefix, then read the head once more.
  const recorded = await hq.recordDesignVersion({
    designId: design.id,
    branch: pull.headRef,
    headSha: pull.headSha,
    summary,
    content: snapshot(file),
    branchPrefix: prefix,
  })
  const after = await github.getPull(pullNumber)
  if (after.state !== "open") {
    return fail(
      `Version ${recorded.versionNumber} was recorded, but pull request ${pullNumber} is no ` +
        "longer open.",
    )
  }
  await hq.recordDesignPullRequest({
    branch: pull.headRef,
    number: pullNumber,
    state: "open",
    headSha: after.headSha,
  })
  if (after.headSha !== pull.headSha) {
    return fail(
      `Version ${recorded.versionNumber} was recorded at ${pull.headSha.slice(0, 7)}, but the ` +
        `pull request moved to ${after.headSha.slice(0, 7)} meanwhile. It cannot be accepted ` +
        "until the draft is recorded again at the new head.",
    )
  }
  return { ok: true, versionNumber: recorded.versionNumber }
}
