// A line diff for comparing two versions of a design file. Pure.

export interface DiffLine {
  kind: "same" | "add" | "del"
  text: string
}

/** Past this many table cells the diff gives up on matching and reports delete-all, add-all. */
const MAX_CELLS = 4_000_000

const linesOf = (text: string) => (text === "" ? [] : text.split("\n"))

/** The longest-common-subsequence diff; on a tie deletions come before additions. */
export function diffLines(a: string, b: string): DiffLine[] {
  const x = linesOf(a)
  const y = linesOf(b)
  let start = 0
  while (start < x.length && start < y.length && x[start] === y[start]) start++
  let endX = x.length
  let endY = y.length
  while (endX > start && endY > start && x[endX - 1] === y[endY - 1]) {
    endX--
    endY--
  }
  const out: DiffLine[] = x.slice(0, start).map((text) => ({ kind: "same", text }))
  const mid = lcsDiff(x.slice(start, endX), y.slice(start, endY))
  out.push(...mid)
  out.push(...x.slice(endX).map((text): DiffLine => ({ kind: "same", text })))
  return out
}

function lcsDiff(x: string[], y: string[]): DiffLine[] {
  const n = x.length
  const m = y.length
  if ((n + 1) * (m + 1) > MAX_CELLS) {
    return [
      ...x.map((text): DiffLine => ({ kind: "del", text })),
      ...y.map((text): DiffLine => ({ kind: "add", text })),
    ]
  }
  // len[i][j] is the common length of x[i..] and y[j..].
  const w = m + 1
  const len = new Uint32Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      len[i * w + j] =
        x[i] === y[j]
          ? (len[(i + 1) * w + j + 1] ?? 0) + 1
          : Math.max(len[(i + 1) * w + j] ?? 0, len[i * w + j + 1] ?? 0)
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      out.push({ kind: "same", text: x[i] ?? "" })
      i++
      j++
    } else if ((len[(i + 1) * w + j] ?? 0) >= (len[i * w + j + 1] ?? 0)) {
      out.push({ kind: "del", text: x[i] ?? "" })
      i++
    } else {
      out.push({ kind: "add", text: y[j] ?? "" })
      j++
    }
  }
  for (; i < n; i++) out.push({ kind: "del", text: x[i] ?? "" })
  for (; j < m; j++) out.push({ kind: "add", text: y[j] ?? "" })
  return out
}
