// Path globs without a regular expression, so a hostile glob cannot backtrack. Pure.
//
// Syntax: `**` as a whole segment matches zero or more directories (a trailing one needs at least
// one more segment, so `payments/**` is not `payments` itself); `*` is any run of characters inside
// one segment, never a slash; `?` is exactly one character; everything else is literal and the match
// is against the whole path. A `**` inside a longer segment (`a**b`) is a single `*`.

/**
 * The longest path hq reads as a path (the length hq stores a reported file at, `FILE_MAX_CHARS`;
 * a test pins the two equal). A longer one is not a path of this repository: it is refused, so a
 * hostile list cannot make the matcher chew on megabytes, and the file list reads as unknown.
 */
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
