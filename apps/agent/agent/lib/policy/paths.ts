/**
 * What an implementer's push may never carry, and the matcher that reads it.
 *
 * @remarks
 * The agent's own copy of hq's `PUSH_REFUSED_GLOBS`, `PUSH_REFUSED_EXEMPT`, `isCleanPath` and
 * `matchesGlob` (`apps/hq/src/policy/{constants,glob}.ts`): hq's is the source of truth and
 * `tests/policy/paths.test.ts` holds the two equal over a table, so a change on one side fails
 * there. They are copied rather than imported because the agent bundles its own code and never
 * imports hq's.
 *
 * Syntax: `**` as a whole segment matches zero or more directories (a trailing one needs at least
 * one more segment); `*` is any run of characters inside one segment, never a slash; `?` is exactly
 * one character; everything else is literal and the match is against the whole path. There is no
 * regular expression, so a hostile glob cannot backtrack.
 *
 * Only two things are refused: what runs with the repository's secrets on a push (`.github/**` and
 * the bare path `.github`, a symlink) and what a build loads (`**` + `/.env*`). Name heuristics
 * (`*secret*`, `*.pem`, `*.key`) are not a push rule: they block products whose feature is secrets
 * and cannot stop a leak (a deleted branch's commit stays reachable by sha); leak detection is
 * content-based (GitHub push protection and secret scanning).
 */

export const PUSH_REFUSED_GLOBS: readonly string[] = Object.freeze([
  ".github/**",
  ".github",
  "**/.env*",
])

/** Matched by {@link PUSH_REFUSED_GLOBS} and allowed: no secrets, and orgs edit them legitimately. */
export const PUSH_REFUSED_EXEMPT: readonly string[] = Object.freeze([
  "**/.env.example",
  "**/.env.sample",
  "**/.env.template",
])

/** The longest path read as a path: a longer one is not a path of this repository (hq's cap). */
export const PATH_MAX_CHARS = 500

/** True for a repo-relative path with no spelling that could slip past a glob. */
export function isCleanPath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0 || path.length > PATH_MAX_CHARS) return false
  if (path.includes("\\") || path.includes("\0")) return false
  return path.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..")
}

function segmentMatches(segment: string, pattern: string): boolean {
  const s = Array.from(segment)
  const p = Array.from(pattern)
  let si = 0
  let pi = 0
  let star = -1
  let mark = 0
  while (si < s.length) {
    const pc = p[pi]
    if (pc === "*") {
      star = pi
      mark = si
      pi += 1
    } else if (pc !== undefined && (pc === "?" || pc === s[si])) {
      si += 1
      pi += 1
    } else if (star !== -1) {
      pi = star + 1
      mark += 1
      si = mark
    } else {
      return false
    }
  }
  while (p[pi] === "*") pi += 1
  return pi === p.length
}

export function matchesGlob(path: string, glob: string): boolean {
  if (typeof path !== "string" || typeof glob !== "string") return false
  if (path === "" || glob === "") return false
  const segs = path.split("/")
  const pats = glob.split("/")
  const memo = new Map<number, boolean>()
  const key = (gi: number, pi: number) => gi * (segs.length + 1) + pi
  const go = (gi: number, pi: number): boolean => {
    const hit = memo.get(key(gi, pi))
    if (hit !== undefined) return hit
    let result: boolean
    const pat = pats[gi]
    if (pat === undefined) {
      result = pi === segs.length
    } else if (pat === "**") {
      const last = gi === pats.length - 1
      result = false
      // A trailing `**` takes at least one segment; any other takes zero or more.
      for (let take = last ? 1 : 0; pi + take <= segs.length && !result; take += 1) {
        result = go(gi + 1, pi + take)
      }
    } else {
      const seg = segs[pi]
      result = seg !== undefined && segmentMatches(seg, pat) && go(gi + 1, pi + 1)
    }
    memo.set(key(gi, pi), result)
    return result
  }
  return go(0, 0)
}

/** The globs `allowWorkflowChanges` lifts, and only these: never an env path. */
const WORKFLOW_GLOBS: readonly string[] = [".github/**", ".github"]

/**
 * The reason a push may not carry these paths, or null. A path that is not a clean repository path
 * (empty, `..`, a backslash, a double slash, longer than {@link PATH_MAX_CHARS}) cannot be read, so
 * it fails closed. `allowWorkflowChanges` (the deployer's `FACTORY_ALLOW_WORKFLOW_CHANGES`) lifts
 * `.github/**` and `.github` and never an env path.
 */
export function pushPathRefusal(
  paths: readonly string[],
  allowWorkflowChanges: boolean,
): string | null {
  for (const path of paths) {
    if (!isCleanPath(path)) {
      return `the path ${JSON.stringify(path).slice(0, 120)} is not a clean repository path, so it cannot be checked`
    }
    if (PUSH_REFUSED_EXEMPT.some((glob) => matchesGlob(path, glob))) {
      continue
    }
    for (const glob of PUSH_REFUSED_GLOBS) {
      if (allowWorkflowChanges && WORKFLOW_GLOBS.includes(glob)) {
        continue
      }
      if (matchesGlob(path, glob)) {
        return `${path} matches ${glob}: a push may not carry workflow files or env files`
      }
    }
  }
  return null
}
