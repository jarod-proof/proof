/**
 * What a design is on GitHub, and the one trust check on a design pull request.
 *
 * @remarks
 * A design is one file, `design/<slug>.<html|svg|md>`, on a branch `<prefix>design-<slug>-v<N>`
 * (`prefix` is the factory's `FACTORY_BRANCH_PREFIX`, `agent/` by default). hq keeps its own
 * copies of the file vocabulary (`apps/hq/src/design/constants.ts`); the agent never imports hq's
 * source, so the copies here are held to hq's by `tests/design/ref.test.ts`, which does.
 *
 * `ownDesignPr` is the single predicate behind both the hook that records a design pull request
 * and the tool that records a design version: a pull request that fails it is recorded by nobody.
 * It trusts only what GitHub reported: the head and base repositories, the head ref, the author's
 * login, its type and its association with the repository. Nothing here reads the pull request's
 * title, body or files, and nothing a model said.
 */

export const DESIGN_DIR = "design"
export const DESIGN_EXTENSIONS = ["html", "svg", "md"] as const
export type DesignExtension = (typeof DESIGN_EXTENSIONS)[number]

/** The most bytes of file a version may store, in UTF-8 bytes (hq's `DESIGN_CONTENT_MAX_BYTES`). */
export const DESIGN_CONTENT_MAX_BYTES = 200_000

/** Lower-case words joined by single hyphens: it is a file name and a branch segment. */
const SLUG_BODY = "[a-z0-9]+(?:-[a-z0-9]+)*"
const SLUG = new RegExp(`^${SLUG_BODY}$`)
const DESIGN_REF = new RegExp(`^design-(${SLUG_BODY})-v([1-9]\\d*)$`)

/** `design/<slug>.<ext>`; a slug that could leave the directory, or an unknown extension, throws. */
export function designPath(slug: string, ext: DesignExtension): string {
  if (!SLUG.test(slug)) throw new Error(`not a design slug: ${JSON.stringify(slug)}`)
  if (!DESIGN_EXTENSIONS.includes(ext)) throw new Error(`not a design extension: ${String(ext)}`)
  return `${DESIGN_DIR}/${slug}.${ext}`
}

/**
 * The slug and version a design ref names, or null for any other ref. Strict: the ref starts with
 * `prefix` and the rest is exactly `design-<slug>-v<N>`, so a ref with a subdirectory, an upper
 * case letter, a version of zero or a different prefix is not a design ref. (hq's own
 * `parseDesignBranch` is looser and reads any one-segment prefix; hq is told the prefix as well.)
 */
export function parseDesignRef(
  ref: string,
  prefix: string,
): { slug: string; version: number } | null {
  if (prefix === "" || !ref.startsWith(prefix)) return null
  const match = DESIGN_REF.exec(ref.slice(prefix.length))
  if (!match?.[1] || !match[2]) return null
  return { slug: match[1], version: Number(match[2]) }
}

/** Whether `ref` is a design branch of the factory: `<prefix>design-<kebab>-v<N>`. */
export const isDesignRef = (ref: string, prefix: string): boolean =>
  parseDesignRef(ref, prefix) !== null

/** One changed file as GitHub lists it on a pull request. */
export interface PullFile {
  filename: string
  status: string
  previous_filename?: string | null
}

/**
 * True only when the pull request changes exactly one file, `design/<slug>.<ext>`, added or
 * modified: no second file, no rename or copy (any `previous_filename`), no deletion, no other
 * directory or slug. A slug that is not a slug is false, never a throw.
 */
export function designFilesOnly(
  files: readonly PullFile[],
  slug: string,
  extension: DesignExtension,
): boolean {
  if (files.length !== 1 || !SLUG.test(slug) || !DESIGN_EXTENSIONS.includes(extension)) return false
  const [file] = files
  return (
    file !== undefined &&
    file.filename === designPath(slug, extension) &&
    (file.status === "added" || file.status === "modified") &&
    (file.previous_filename === undefined || file.previous_filename === null)
  )
}

/** What GitHub says about a pull request's origin and author. */
export interface DesignPrOrigin {
  /** `owner/name` of the head repository; null when it is gone (a deleted fork). */
  headRepo: string | null
  baseRepo: string
  headRef: string
  authorLogin: string
  /** GitHub's `user.type`: `Bot`, `User`, `Organization`. */
  authorType: string
  /** GitHub's `author_association`: `OWNER`, `MEMBER`, `COLLABORATOR`, `NONE`, ... */
  authorAssociation: string
}

/** Who is a trusted person: the repository's own owner, members and collaborators. */
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"])

const lower = (value: string) => value.toLowerCase()

/**
 * The one trust predicate of the hook and the tool. A design pull request is the factory's own
 * when ALL hold:
 *
 * - the head repository is present and equals the base repository and the factory repository
 *   (`ctx.repo`), lower-cased: not a fork, not another repository;
 * - the head ref passes {@link isDesignRef} for `ctx.prefix`;
 * - its author is the App itself: login equal to `ctx.botLogin` (the App's own login,
 *   `<App slug>[bot]`, compared lower-cased) with type `Bot`; or a person (type `User`) whose
 *   association is OWNER, MEMBER or COLLABORATOR.
 *
 * `botLogin` is the App's login and never a persona or mention name: a bot called `foreman[bot]`
 * is not the App unless that is its slug, and an empty `botLogin` matches nobody.
 */
export function ownDesignPr(
  facts: DesignPrOrigin,
  ctx: { repo: string; prefix: string; botLogin: string },
): boolean {
  if (facts.headRepo === null || ctx.repo === "") return false
  const factory = lower(ctx.repo)
  if (lower(facts.headRepo) !== factory || lower(facts.baseRepo) !== factory) return false
  if (!isDesignRef(facts.headRef, ctx.prefix)) return false
  if (facts.authorType === "Bot") {
    return ctx.botLogin !== "" && lower(facts.authorLogin) === lower(ctx.botLogin)
  }
  return facts.authorType === "User" && TRUSTED_ASSOCIATIONS.has(facts.authorAssociation)
}
