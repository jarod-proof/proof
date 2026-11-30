// What changed between two policies, as leaf paths. Pure.
import type { PolicyChange, PolicyConfig } from "./types"

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => same(v, b[i]))
  }
  if (isObject(a) && isObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    return [...keys].every((k) => same(a[k], b[k]))
  }
  return Object.is(a, b)
}

function walk(before: unknown, after: unknown, path: string, out: PolicyChange[]): void {
  if (isObject(before) && isObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)])
    for (const k of keys) walk(before[k], after[k], path ? `${path}.${k}` : k, out)
    return
  }
  if (!same(before, after)) out.push({ path, before, after })
}

/** Leaf paths such as `autonomy.sentry`; an array is one leaf. Ordered by path. */
export function diffPolicy(before: PolicyConfig, after: PolicyConfig): PolicyChange[] {
  const out: PolicyChange[] = []
  walk(before, after, "", out)
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}
