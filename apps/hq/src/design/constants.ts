// The design vocabulary: where a design file lives, what its branch is called and how big its
// snapshot may be. Pure: the schema imports this, never the reverse.

export const DESIGN_DIR = "design"
export const DESIGN_EXTENSIONS = ["html", "svg", "md"] as const
export type DesignExtension = (typeof DESIGN_EXTENSIONS)[number]

/** The most bytes of file a version may store, counted in UTF-8 bytes, not characters. */
export const DESIGN_CONTENT_MAX_BYTES = 200_000

export const DESIGN_AUTHOR_TYPES = ["person", "agent"] as const
export type DesignAuthorType = (typeof DESIGN_AUTHOR_TYPES)[number]

export const DESIGN_COMMENT_STATUSES = ["open", "resolved"] as const
export type DesignCommentStatus = (typeof DESIGN_COMMENT_STATUSES)[number]

export const DESIGN_PR_STATES = ["open", "merged", "closed"] as const
export type DesignPrState = (typeof DESIGN_PR_STATES)[number]

/** Lower-case words joined by single hyphens: it is a file name and a branch segment. */
const SLUG_BODY = "[a-z0-9]+(?:-[a-z0-9]+)*"
export const DESIGN_SLUG_PATTERN = `^${SLUG_BODY}$`
const SLUG = new RegExp(DESIGN_SLUG_PATTERN)

// The prefix is `[\w.-]+` as I23 pins it, so "../design-x-v1" parses. Task 9's recordVersion
// refuses any branch that is not exactly `designBranch(prefix, slug, next)` for the configured
// prefix, and Task 15 URL-encodes every segment of a branch link.
const BRANCH = new RegExp(`^[\\w.-]+/design-(${SLUG_BODY})-v([1-9]\\d*)$`)

function assertSlug(slug: string): void {
  if (!SLUG.test(slug)) throw new Error(`not a design slug: ${JSON.stringify(slug)}`)
}

/** `design/<slug>.<ext>`; a slug that could leave the directory, or an unknown extension, throws. */
export function designPath(slug: string, ext: DesignExtension): string {
  assertSlug(slug)
  if (!DESIGN_EXTENSIONS.includes(ext)) throw new Error(`not a design extension: ${String(ext)}`)
  return `${DESIGN_DIR}/${slug}.${ext}`
}

/** `<prefix>design-<slug>-v<n>`; the prefix is the factory's branch prefix (`agent/`). */
export function designBranch(prefix: string, slug: string, n: number): string {
  assertSlug(slug)
  if (!Number.isInteger(n) || n < 1) throw new Error(`not a version number: ${String(n)}`)
  return `${prefix}design-${slug}-v${n}`
}

/** The slug and version a design branch names, or null for any other ref. */
export function parseDesignBranch(ref: string): { slug: string; version: number } | null {
  const m = BRANCH.exec(ref)
  if (!m?.[1] || !m[2]) return null
  return { slug: m[1], version: Number(m[2]) }
}
