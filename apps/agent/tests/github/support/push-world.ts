import { COMPARE_FILE_CAP, type PushCheckGitHub } from "#lib/github/push-check.js"

/** A fake GitHub for the push check: the interface's own shapes, over a world a push can change. */
export const SHA = (n: number) => String(n).repeat(40).slice(0, 40)

export interface World {
  default: string
  heads: Record<string, string>
  tags: Record<string, string>
  /** What a compare of a head sha lists. */
  files: Record<string, { filename: string; previousFilename?: string | null }[]>
}

/** A GitHub that remembers every call in order, and the world a push changes. */
export function github(
  world: World,
  faults: Partial<Record<keyof PushCheckGitHub, () => never>> = {},
) {
  const calls: string[] = []
  const deleted: { kind: string; name: string }[] = []
  const gh: PushCheckGitHub = {
    defaultBranch: async () => {
      calls.push("defaultBranch")
      faults.defaultBranch?.()
      return world.default
    },
    listRefs: async () => {
      calls.push("listRefs")
      faults.listRefs?.()
      return { heads: { ...world.heads }, tags: { ...world.tags } }
    },
    branchTip: async (branch) => {
      calls.push(`branchTip:${branch}`)
      faults.branchTip?.()
      const tip = world.heads[branch]
      if (tip === undefined) throw new Error("404: no such branch")
      return tip
    },
    compareFiles: async (base, headSha) => {
      calls.push(`compare:${base}:${headSha}`)
      faults.compareFiles?.()
      const files = world.files[headSha] ?? []
      return {
        files: files.map((f) => ({
          filename: f.filename,
          previousFilename: f.previousFilename ?? null,
        })),
        fileCap: COMPARE_FILE_CAP,
      }
    },
    deleteRef: async (ref) => {
      calls.push(`delete:${ref.kind}:${ref.name}`)
      faults.deleteRef?.()
      deleted.push(ref)
      if (ref.kind === "heads") delete world.heads[ref.name]
      else delete world.tags[ref.name]
    },
  }
  return { gh, calls, deleted }
}

export const newWorld = (over: Partial<World> = {}): World => ({
  default: "main",
  heads: { main: SHA(9) },
  tags: {},
  files: {},
  ...over,
})
