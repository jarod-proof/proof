import { describe, expect, test, vi } from "vitest"
import {
  COMPARE_FILE_CAP,
  createPushCheckGitHub,
  guardPushedBranch,
  LEASE_RESET_MESSAGE,
  type PushCheckDeps,
} from "#lib/github/push-check.js"
import { LEASE_RESET_ATTEMPTS, type LeaseSandbox, runGitPush } from "#lib/github/lease.js"
import { mintScopedToken } from "#lib/github/lease.js"
import { PolicyRefusal } from "#lib/policy/gate.js"
import { github, newWorld, SHA, type World } from "./support/push-world.js"

/**
 * The check made from OUTSIDE the sandbox after (and around) an implementer's push: the refs that
 * moved while the push lease was open are read from GitHub, compared against the default branch and
 * deleted when they carry a refused path. The fake below speaks the interface's real shapes; the
 * measured compare cap (300, page one only, A0 K14c) is the library's own constant.
 */

const AFTER = SHA(2)
const RESET_ERROR = new Error(LEASE_RESET_MESSAGE)
const OK = { exitCode: 0, stdout: "pushed", stderr: "", truncated: false }

function setup(
  world: World,
  options: {
    faults?: Parameters<typeof github>[1]
    failAttempt?: () => Promise<boolean>
    stopSandbox?: PushCheckDeps["stopSandbox"] | null
    allowWorkflowChanges?: boolean
    branch?: string
  } = {},
) {
  const gw = github(world, options.faults)
  const notify = vi.fn(async () => undefined)
  const failAttempt = vi.fn(options.failAttempt ?? (async () => true))
  const log = { error: vi.fn(), warn: vi.fn() }
  const stopSandbox =
    options.stopSandbox === null
      ? undefined
      : (options.stopSandbox ??
        vi.fn(async () => {
          gw.calls.push("stopSandbox")
        }))
  const deps: PushCheckDeps = {
    gh: gw.gh,
    repo: "acme/widgets",
    branch: options.branch ?? "agent/x",
    allowWorkflowChanges: options.allowWorkflowChanges ?? false,
    notify,
    failAttempt,
    ...(stopSandbox === undefined ? {} : { stopSandbox }),
    log,
  }
  return { ...gw, deps, notify, failAttempt, log, stopSandbox }
}

/** A push that lands `changes` on the world and answers `result`. */
const pushing =
  (world: World, changes: (w: World) => void, result: unknown = OK) =>
  async () => {
    changes(world)
    return result as typeof OK
  }

const finding = async (promise: Promise<unknown>): Promise<PolicyRefusal> => {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(PolicyRefusal)
  return error as PolicyRefusal
}

describe("guardPushedBranch: a clean push", () => {
  test("a branch whose diff touches only apps/hq/src/x.ts stays and the push output is returned", async () => {
    const world = newWorld({ files: { [AFTER]: [{ filename: "apps/hq/src/x.ts" }] } })
    const t = setup(world)
    const out = await guardPushedBranch(
      t.deps,
      pushing(world, (w) => (w.heads["agent/x"] = AFTER)),
    )
    expect(out).toBe(OK)
    expect(t.deleted).toEqual([])
    expect(t.failAttempt).not.toHaveBeenCalled()
    expect(t.notify).not.toHaveBeenCalled()
  })

  test("a .env.example edit on the named branch stays", async () => {
    const world = newWorld({ files: { [AFTER]: [{ filename: "apps/app/.env.example" }] } })
    const t = setup(world)
    await expect(
      guardPushedBranch(
        t.deps,
        pushing(world, (w) => (w.heads["agent/x"] = AFTER)),
      ),
    ).resolves.toBe(OK)
  })

  test("refs are read before the push and again after, the tip comes from GitHub's read, and the compare is against the default branch", async () => {
    const world = newWorld({ files: { [AFTER]: [{ filename: "src/a.ts" }] } })
    const t = setup(world)
    const push = pushing(world, (w) => {
      t.calls.push("push")
      w.heads["agent/x"] = AFTER
    })
    await guardPushedBranch(t.deps, push)
    expect(t.calls).toEqual([
      "defaultBranch",
      "listRefs",
      "push",
      "listRefs",
      "branchTip:agent/x",
      `compare:main:${AFTER}`,
    ])
  })

  test("a failed first read refuses the push before any push call", async () => {
    const world = newWorld()
    const t = setup(world, {
      faults: {
        listRefs: () => {
          throw new Error("503")
        },
      },
    })
    const push = vi.fn(async () => OK)
    await finding(guardPushedBranch(t.deps, push))
    expect(push).not.toHaveBeenCalled()
    for (const read of ["defaultBranch"] as const) {
      const failing = setup(newWorld(), {
        faults: {
          [read]: () => {
            throw new Error("503")
          },
        },
      })
      await finding(guardPushedBranch(failing.deps, push))
    }
    expect(push).not.toHaveBeenCalled()
  })
})

describe("guardPushedBranch: a refused path", () => {
  test("a named branch that is not the checked-out one and touches .github/actions/x/action.yml is deleted, the attempt fails and PolicyRefusal is thrown", async () => {
    const world = newWorld({
      files: { [AFTER]: [{ filename: "src/a.ts" }, { filename: ".github/actions/x/action.yml" }] },
    })
    const t = setup(world, { branch: "agent/other" })
    const refusal = await finding(
      guardPushedBranch(
        t.deps,
        pushing(world, (w) => (w.heads["agent/other"] = AFTER)),
      ),
    )
    expect(t.deleted).toEqual([{ kind: "heads", name: "agent/other" }])
    expect(t.failAttempt).toHaveBeenCalledTimes(1)
    expect(t.notify).toHaveBeenCalledWith(
      "guardrail_tripped",
      expect.stringContaining("agent/other"),
    )
    expect(refusal.message).toContain("agent/other")
    expect(refusal.message).toContain(".github/actions/x/action.yml")
  })

  test("a second branch pushed during the lease that touches .github/ is deleted and the attempt failed, while the named branch with clean paths is left", async () => {
    const world = newWorld({
      files: {
        [AFTER]: [{ filename: "src/a.ts" }],
        [SHA(3)]: [{ filename: ".github/actions/x/action.yml" }],
      },
    })
    const t = setup(world)
    await finding(
      guardPushedBranch(
        t.deps,
        pushing(world, (w) => {
          w.heads["agent/x"] = AFTER
          w.heads["agent/sneak"] = SHA(3)
        }),
      ),
    )
    expect(t.deleted).toEqual([{ kind: "heads", name: "agent/sneak" }])
    expect(world.heads["agent/x"]).toBe(AFTER)
    expect(t.failAttempt).toHaveBeenCalled()
  })

  test("a branch another session moved during the lease with clean paths is left alone: no delete, the attempt is not failed, the push output is returned", async () => {
    const world = newWorld({
      heads: { main: SHA(9), "agent/theirs": SHA(4) },
      files: { [AFTER]: [{ filename: "src/a.ts" }], [SHA(5)]: [{ filename: "docs/readme.md" }] },
    })
    const t = setup(world)
    const out = await guardPushedBranch(
      t.deps,
      pushing(world, (w) => {
        w.heads["agent/x"] = AFTER
        w.heads["agent/theirs"] = SHA(5)
      }),
    )
    expect(out).toBe(OK)
    expect(t.deleted).toEqual([])
    expect(t.failAttempt).not.toHaveBeenCalled()
  })

  test("a branch that did not move is never compared", async () => {
    const world = newWorld({
      heads: { main: SHA(9), "agent/old": SHA(4) },
      files: { [SHA(4)]: [{ filename: ".github/x" }] },
    })
    const t = setup(world)
    await guardPushedBranch(
      t.deps,
      pushing(world, (w) => (w.heads["agent/x"] = AFTER)),
    )
    expect(t.calls.some((c) => c.includes(SHA(4)))).toBe(false)
  })

  test("a rename out of .github/ (previousFilename) is refused", async () => {
    const world = newWorld({
      files: {
        [AFTER]: [{ filename: "docs/ci.yml", previousFilename: ".github/workflows/ci.yml" }],
      },
    })
    const t = setup(world)
    await finding(
      guardPushedBranch(
        t.deps,
        pushing(world, (w) => (w.heads["agent/x"] = AFTER)),
      ),
    )
    expect(t.deleted).toEqual([{ kind: "heads", name: "agent/x" }])
  })

  test("with allowWorkflowChanges a .github/ diff stays and a .env.local diff is still deleted", async () => {
    const world = newWorld({
      files: {
        [AFTER]: [{ filename: ".github/workflows/ci.yml" }],
        [SHA(3)]: [{ filename: "apps/a/.env.local" }],
      },
    })
    const t = setup(world, { allowWorkflowChanges: true })
    await finding(
      guardPushedBranch(
        t.deps,
        pushing(world, (w) => {
          w.heads["agent/x"] = AFTER
          w.heads["agent/env"] = SHA(3)
        }),
      ),
    )
    expect(t.deleted).toEqual([{ kind: "heads", name: "agent/env" }])
    expect(world.heads["agent/x"]).toBe(AFTER)
  })

  test("a path that is not clean fails closed and deletes the branch", async () => {
    const world = newWorld({ files: { [AFTER]: [{ filename: "a/../.github/x" }] } })
    const t = setup(world)
    await finding(
      guardPushedBranch(
        t.deps,
        pushing(world, (w) => (w.heads["agent/x"] = AFTER)),
      ),
    )
    expect(t.deleted).toEqual([{ kind: "heads", name: "agent/x" }])
  })
})

describe("guardPushedBranch: the compare cap and what cannot be verified", () => {
  const padded = (count: number, withWorkflow: boolean) => [
    ...Array.from({ length: count }, (_, i) => ({
      filename: `.claude/f${String(i).padStart(4, "0")}.md`,
    })),
    ...(withWorkflow ? [{ filename: ".github/workflows/ci.yml" }] : []),
  ]

  test("a compare reply with files.length at the cap (300, the workflow path cut off) is a finding and the named branch is deleted; 299 files are read as complete", async () => {
    expect(COMPARE_FILE_CAP).toBe(300)
    const world = newWorld({
      files: { [AFTER]: padded(COMPARE_FILE_CAP, true).slice(0, COMPARE_FILE_CAP) },
    })
    const t = setup(world)
    const refusal = await finding(
      guardPushedBranch(
        t.deps,
        pushing(world, (w) => (w.heads["agent/x"] = AFTER)),
      ),
    )
    expect(t.deleted).toEqual([{ kind: "heads", name: "agent/x" }])
    expect(refusal.message).toMatch(/300/)

    const world299 = newWorld({ files: { [AFTER]: padded(COMPARE_FILE_CAP - 1, false) } })
    const clean = setup(world299)
    await expect(
      guardPushedBranch(
        clean.deps,
        pushing(world299, (w) => (w.heads["agent/x"] = AFTER)),
      ),
    ).resolves.toBe(OK)
  })

  test("a compare error, a timeout, a missing tip and a delete error each fail the attempt (and delete the named branch when the delete is possible)", async () => {
    const abort = () => {
      throw new DOMException("The operation timed out", "TimeoutError")
    }
    const cases: [string, Parameters<typeof github>[1]][] = [
      [
        "a compare error",
        {
          compareFiles: () => {
            throw new Error("502")
          },
        },
      ],
      ["a timeout", { compareFiles: abort }],
    ]
    for (const [name, faults] of cases) {
      const world = newWorld({ files: { [AFTER]: [{ filename: "src/a.ts" }] } })
      const t = setup(world, { faults })
      await finding(
        guardPushedBranch(
          t.deps,
          pushing(world, (w) => (w.heads["agent/x"] = AFTER)),
        ),
      )
      expect(t.deleted, name).toEqual([{ kind: "heads", name: "agent/x" }])
      expect(t.failAttempt, name).toHaveBeenCalled()
    }
    // A missing tip after a push that returned 0 is a finding too.
    const world = newWorld()
    const t = setup(world)
    await finding(guardPushedBranch(t.deps, async () => OK))
    expect(t.failAttempt).toHaveBeenCalled()
  })

  test("another moved branch that cannot be verified is left and named in the notification", async () => {
    const world = newWorld({ files: { [AFTER]: [{ filename: "src/a.ts" }] } })
    const t = setup(world, {
      faults: {
        compareFiles: (() => {
          let n = 0
          return () => {
            n += 1
            if (n === 2) throw new Error("502")
          }
        })() as never,
      },
    })
    await finding(
      guardPushedBranch(
        t.deps,
        pushing(world, (w) => {
          w.heads["agent/x"] = AFTER
          w.heads["agent/theirs"] = SHA(5)
        }),
      ),
    )
    expect(t.deleted.map((d) => d.name)).not.toContain("agent/theirs")
    expect(world.heads["agent/theirs"]).toBe(SHA(5))
    expect(JSON.stringify(t.notify.mock.calls)).toContain("agent/theirs")
  })

  test("a refused push with a delete that fails still throws PolicyRefusal and logs that the branch remains", async () => {
    const world = newWorld({ files: { [AFTER]: [{ filename: ".github/workflows/x.yml" }] } })
    const t = setup(world, {
      faults: {
        deleteRef: () => {
          throw new Error("403")
        },
      },
    })
    const refusal = await finding(
      guardPushedBranch(
        t.deps,
        pushing(world, (w) => (w.heads["agent/x"] = AFTER)),
      ),
    )
    expect(world.heads["agent/x"]).toBe(AFTER)
    expect(refusal.message).toMatch(/remain/i)
    expect(JSON.stringify(t.log.error.mock.calls)).toMatch(/remain/i)
    expect(t.failAttempt).toHaveBeenCalled()
  })
})

describe("guardPushedBranch: tags, the default branch and refs that went away", () => {
  test("a v* tag created or moved during the lease is deleted, the attempt failed and guardrail_tripped sent; a tag that did not move and a new tag not named v* are left", async () => {
    const world = newWorld({
      tags: { "v1.0.0": SHA(6), v2: SHA(6), "old-note": SHA(6) },
      files: { [AFTER]: [{ filename: "src/a.ts" }] },
    })
    const t = setup(world)
    await finding(
      guardPushedBranch(
        t.deps,
        pushing(world, (w) => {
          w.heads["agent/x"] = AFTER
          w.tags["v1.0.0"] = SHA(7) // moved
          w.tags["v9.9.9"] = SHA(7) // new
          w.tags["nightly"] = SHA(7) // new, not v*
        }),
      ),
    )
    expect(t.deleted.map((d) => `${d.kind}:${d.name}`).sort()).toEqual([
      "tags:v1.0.0",
      "tags:v9.9.9",
    ])
    expect(world.tags).toMatchObject({ v2: SHA(6), "old-note": SHA(6), nightly: SHA(7) })
    expect(t.notify).toHaveBeenCalledWith("guardrail_tripped", expect.stringContaining("v9.9.9"))
    expect(t.failAttempt).toHaveBeenCalled()
  })

  test("skipping the tag comparison would let a v* tag through: a tag-only push is still a finding", async () => {
    const world = newWorld({ tags: {} })
    const t = setup(world)
    await finding(
      guardPushedBranch(
        t.deps,
        pushing(world, (w) => (w.tags["v3.0.0"] = SHA(7))),
      ),
    )
    expect(t.deleted).toEqual([{ kind: "tags", name: "v3.0.0" }])
  })

  test("a moved default branch sends guardrail_tripped, fails the attempt, deletes nothing and calls no pause", async () => {
    const world = newWorld({ files: { [AFTER]: [{ filename: "src/a.ts" }] } })
    const t = setup(world)
    const refusal = await finding(
      guardPushedBranch(
        t.deps,
        pushing(world, (w) => {
          w.heads.main = SHA(8)
          w.heads["agent/x"] = AFTER
        }),
      ),
    )
    expect(t.deleted).toEqual([])
    expect(t.notify).toHaveBeenCalledWith("guardrail_tripped", expect.stringContaining("main"))
    expect(t.notify).toHaveBeenCalledWith("guardrail_tripped", expect.stringContaining(SHA(8)))
    expect(t.failAttempt).toHaveBeenCalled()
    expect(refusal.message).toContain("main")
    // The default branch is never compared against itself.
    expect(t.calls.some((c) => c.startsWith("compare:main:" + SHA(8)))).toBe(false)
  })

  test("a ref that disappeared during the lease is notified and is not a finding: the attempt stays running", async () => {
    const world = newWorld({
      heads: { main: SHA(9), "agent/theirs": SHA(4), "release/1": SHA(4) },
      files: { [AFTER]: [{ filename: "src/a.ts" }] },
    })
    const t = setup(world)
    const out = await guardPushedBranch(
      t.deps,
      pushing(world, (w) => {
        w.heads["agent/x"] = AFTER
        delete w.heads["agent/theirs"]
        delete w.heads["release/1"]
      }),
    )
    expect(out).toBe(OK)
    expect(t.failAttempt).not.toHaveBeenCalled()
    expect(t.deleted).toEqual([])
    expect(JSON.stringify(t.notify.mock.calls)).toContain("agent/theirs")
  })

  test("a push that returned 0 with the named tip unchanged (Everything up-to-date) is not a finding", async () => {
    const world = newWorld({ heads: { main: SHA(9), "agent/x": AFTER } })
    const t = setup(world)
    const out = await guardPushedBranch(t.deps, async () => ({
      ...OK,
      stdout: "Everything up-to-date",
    }))
    expect(out.stdout).toBe("Everything up-to-date")
    expect(t.failAttempt).not.toHaveBeenCalled()
    expect(t.deleted).toEqual([])
  })
})

describe("guardPushedBranch: the finally", () => {
  test("a push that threw with a moved .github branch ends in PolicyRefusal naming the branch (the push error is logged)", async () => {
    const world = newWorld({ files: { [AFTER]: [{ filename: ".github/workflows/x.yml" }] } })
    const t = setup(world)
    const refusal = await finding(
      guardPushedBranch(t.deps, async () => {
        world.heads["agent/x"] = AFTER
        throw new Error("the connection dropped")
      }),
    )
    expect(refusal.message).toContain("agent/x")
    expect(
      JSON.stringify(t.log.warn.mock.calls) + JSON.stringify(t.log.error.mock.calls),
    ).toContain("the connection dropped")
    expect(t.deleted).toEqual([{ kind: "heads", name: "agent/x" }])
  })

  test("a push that threw with no moved ref rethrows its own error and fails nothing", async () => {
    const world = newWorld()
    const t = setup(world)
    const boom = new Error("the connection dropped")
    await expect(
      guardPushedBranch(t.deps, async () => {
        throw boom
      }),
    ).rejects.toBe(boom)
    expect(t.failAttempt).not.toHaveBeenCalled()
  })

  test("a push the remote rejected (exit 1) with nothing moved returns its output as it was", async () => {
    const world = newWorld()
    const t = setup(world)
    const rejected = { exitCode: 1, stdout: "", stderr: "rejected", truncated: false }
    await expect(guardPushedBranch(t.deps, async () => rejected)).resolves.toBe(rejected)
    expect(t.failAttempt).not.toHaveBeenCalled()
  })

  test("when failSessionFix returns false (hq down) the finding is still logged, notified and thrown, and the next push is checked from outside again", async () => {
    const world = newWorld({ files: { [AFTER]: [{ filename: ".github/workflows/x.yml" }] } })
    const t = setup(world, { failAttempt: async () => false })
    await finding(
      guardPushedBranch(
        t.deps,
        pushing(world, (w) => (w.heads["agent/x"] = AFTER)),
      ),
    )
    expect(t.notify).toHaveBeenCalled()
    expect(t.log.error).toHaveBeenCalled()
    // A second push through the same deps is read and compared again: nothing is latched in process.
    const second = vi.fn(pushing(world, (w) => (w.heads["agent/y"] = AFTER)))
    await finding(guardPushedBranch(t.deps, second))
    expect(second).toHaveBeenCalledTimes(1)
    expect(t.deleted.map((d) => d.name)).toEqual(["agent/x", "agent/y"])
  })

  test("a notify that throws, or a failAttempt that throws, still ends in PolicyRefusal", async () => {
    const world = newWorld({ files: { [AFTER]: [{ filename: ".github/workflows/x.yml" }] } })
    const t = setup(world, {
      failAttempt: async () => {
        throw new Error("hq")
      },
    })
    t.notify.mockRejectedValue(new Error("slack"))
    await finding(
      guardPushedBranch(
        t.deps,
        pushing(world, (w) => (w.heads["agent/x"] = AFTER)),
      ),
    )
  })
})

describe("guardPushedBranch: a lease reset that failed", () => {
  const resetThrows =
    (world: World, changes: (w: World) => void) => async (): Promise<typeof OK> => {
      changes(world)
      throw RESET_ERROR
    }

  test("still runs the check: the finding names the failed reset and a second branch moved by that push is still deleted", async () => {
    const world = newWorld({
      files: {
        [AFTER]: [{ filename: "src/a.ts" }],
        [SHA(3)]: [{ filename: ".github/workflows/x.yml" }],
      },
    })
    const t = setup(world)
    const refusal = await finding(
      guardPushedBranch(
        t.deps,
        resetThrows(world, (w) => {
          w.heads["agent/x"] = AFTER
          w.heads["agent/sneak"] = SHA(3)
        }),
      ),
    )
    expect(refusal.message).toMatch(/credential/i)
    expect(t.deleted).toEqual([{ kind: "heads", name: "agent/sneak" }])
    expect(t.failAttempt).toHaveBeenCalled()
    expect(t.notify).toHaveBeenCalledWith("guardrail_tripped", expect.stringMatching(/credential/i))
  })

  test("stops the sandbox before the final ref read, and a tag moved by a leftover process after the earlier reads and before the stop is still read, compared and deleted", async () => {
    const world = newWorld({ files: { [AFTER]: [{ filename: "src/a.ts" }] } })
    const t = setup(world, {
      stopSandbox: async () => {
        t.calls.push("stopSandbox")
        world.tags["v7.0.0"] = SHA(7)
      },
    })
    await finding(
      guardPushedBranch(
        t.deps,
        resetThrows(world, (w) => (w.heads["agent/x"] = AFTER)),
      ),
    )
    const stop = t.calls.indexOf("stopSandbox")
    const lastRead = t.calls.lastIndexOf("listRefs")
    expect(stop).toBeGreaterThan(-1)
    expect(stop).toBeLessThan(lastRead)
    expect(t.deleted).toContainEqual({ kind: "tags", name: "v7.0.0" })
  })

  test("names the window (the token's expiry) whatever the stop returns: succeeded, failed, or no stop at all", async () => {
    for (const [mode, stop, says] of [
      ["succeeded", async () => undefined, /stop(ped)? succeeded|was stopped/i],
      [
        "failed",
        async () => {
          throw new Error("no")
        },
        /stop failed/i,
      ],
      ["missing", null, /no stop|could not be stopped/i],
    ] as const) {
      const world = newWorld({ files: { [AFTER]: [{ filename: "src/a.ts" }] } })
      const t = setup(world, { stopSandbox: stop as never })
      const refusal = await finding(
        guardPushedBranch(
          t.deps,
          resetThrows(world, (w) => (w.heads["agent/x"] = AFTER)),
        ),
      )
      expect(refusal.message, mode).toMatch(/expir/i)
      expect(refusal.message, mode).toMatch(says)
      expect(t.failAttempt, mode).toHaveBeenCalled()
    }
  })
})

describe("the reset-failure message is the one endLease throws", () => {
  test("the real runGitPush, with a sandbox whose first setNetworkPolicy succeeds and whose three resets throw, throws an error whose message equals the constant and replaces the push's own result", async () => {
    let policies = 0
    const runs: string[] = []
    const sandbox: LeaseSandbox = {
      name: "sbx_drift",
      run: async ({ command }) => {
        runs.push(command)
        return { exitCode: 0, stderr: "", stdout: "pushed" }
      },
      setNetworkPolicy: async () => {
        policies += 1
        if (policies > 1) throw new Error("the firewall is gone")
      },
      writeTextFile: async () => undefined,
    }
    const error = await runGitPush(sandbox, "agent/x", {
      id: () => "t",
      mint: async () => "ghs_token",
    }).catch((e: unknown) => e)
    // Exactly the text, not a similar one: the guard matches by message.
    expect((error as Error).message).toBe(LEASE_RESET_MESSAGE)
    expect((error as Error).cause).toBeInstanceOf(Error)
    expect(policies).toBe(1 + LEASE_RESET_ATTEMPTS)
    // The push itself ran and succeeded: only the reset's error is what the caller sees.
    expect(runs).toHaveLength(1)
  })
})

describe("createPushCheckGitHub: the real factory, over REST", () => {
  interface Seen {
    method: string
    url: string
    authorization: string | null
  }
  /** A GitHub that answers by the endpoint, recording what it saw. */
  function rest(answer: (method: string, path: string) => unknown) {
    const seen: Seen[] = []
    const fetcher = (async (url: string, init: RequestInit = {}) => {
      const parsed = new URL(url)
      const method = init.method ?? "GET"
      seen.push({
        method,
        url: parsed.pathname + parsed.search,
        authorization: new Headers(init.headers).get("authorization"),
      })
      const body = await answer(method, parsed.pathname + parsed.search)
      return body instanceof Response
        ? body
        : new Response(body === undefined ? null : JSON.stringify(body), {
            status: body === undefined ? 204 : 200,
          })
    }) as unknown as typeof fetch
    return { seen, fetcher }
  }
  const scopes: string[] = []
  const mint = (async (scope: string, _deps: unknown, options?: { strict?: boolean }) => {
    scopes.push(`${scope}:${options?.strict === true ? "strict" : "loose"}`)
    return `token-for-${scope}`
  }) as unknown as typeof mintScopedToken

  test("reads defaultBranch, every page of matching-refs for heads and tags, a branch tip and the compare files, with a repo-read token", async () => {
    scopes.length = 0
    const page = (n: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        ref: `refs/heads/b${n}-${i}`,
        object: { sha: SHA(1), type: "commit", url: "u" },
      }))
    const { seen, fetcher } = rest((_m, path) => {
      if (path === "/repos/acme/widgets") return { default_branch: "main" }
      if (path.startsWith("/repos/acme/widgets/git/matching-refs/heads/")) {
        const p = Number(new URL(`http://x${path}`).searchParams.get("page") ?? "1")
        return p === 1 ? page(1, 100) : p === 2 ? page(2, 3) : []
      }
      if (path.startsWith("/repos/acme/widgets/git/matching-refs/tags/")) {
        return [{ ref: "refs/tags/v1", object: { sha: SHA(2), type: "commit", url: "u" } }]
      }
      if (path === "/repos/acme/widgets/git/ref/heads/agent/x") {
        return { ref: "refs/heads/agent/x", object: { sha: SHA(3), type: "commit", url: "u" } }
      }
      if (path.startsWith("/repos/acme/widgets/compare/main...")) {
        return {
          files: [
            { filename: "a.ts", status: "modified" },
            { filename: "b.ts", previous_filename: "old.ts", status: "renamed" },
          ],
        }
      }
      return new Response("{}", { status: 404 })
    })
    const gh = createPushCheckGitHub({ fetch: fetcher, mint, repo: "acme/widgets" })
    expect(await gh.defaultBranch()).toBe("main")
    const refs = await gh.listRefs()
    expect(Object.keys(refs.heads)).toHaveLength(103)
    expect(refs.tags).toEqual({ v1: SHA(2) })
    expect(await gh.branchTip("agent/x")).toBe(SHA(3))
    expect(await gh.compareFiles("main", SHA(3))).toEqual({
      files: [
        { filename: "a.ts", previousFilename: null },
        { filename: "b.ts", previousFilename: "old.ts" },
      ],
      fileCap: COMPARE_FILE_CAP,
    })
    expect(seen.every((s) => s.authorization === "Bearer token-for-repo-read")).toBe(true)
    expect(new Set(scopes)).toEqual(new Set(["repo-read:strict"]))
  })

  test("a failing page, a non-JSON reply, a 404 tip and a compare without files each throw", async () => {
    const bad = (answer: () => unknown) =>
      createPushCheckGitHub({ fetch: rest(answer).fetcher, mint, repo: "acme/widgets" })
    await expect(bad(() => new Response("x", { status: 500 })).listRefs()).rejects.toThrow()
    await expect(
      bad(() => new Response("<html>", { status: 200 })).defaultBranch(),
    ).rejects.toThrow()
    await expect(
      bad(() => new Response("{}", { status: 404 })).branchTip("agent/x"),
    ).rejects.toThrow()
    await expect(bad(() => ({ nofiles: true })).compareFiles("main", SHA(1))).rejects.toThrow()
    await expect(bad(() => ({ default_branch: 5 })).defaultBranch()).rejects.toThrow()
  })

  test("deleteRef deletes under refs/heads or refs/tags with a repo-push token, minted strict", async () => {
    scopes.length = 0
    const { seen, fetcher } = rest(() => undefined)
    const gh = createPushCheckGitHub({ fetch: fetcher, mint, repo: "acme/widgets" })
    await gh.deleteRef({ kind: "heads", name: "agent/x y" })
    await gh.deleteRef({ kind: "tags", name: "v1.0.0" })
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "DELETE /repos/acme/widgets/git/refs/heads/agent/x%20y",
      "DELETE /repos/acme/widgets/git/refs/tags/v1.0.0",
    ])
    expect(seen.every((s) => s.authorization === "Bearer token-for-repo-push")).toBe(true)
    expect(scopes).toEqual(["repo-push:strict", "repo-push:strict"])
  })

  test("a delete GitHub refuses throws", async () => {
    const gh = createPushCheckGitHub({
      fetch: rest(() => new Response("{}", { status: 422 })).fetcher,
      mint,
      repo: "acme/widgets",
    })
    await expect(gh.deleteRef({ kind: "heads", name: "agent/x" })).rejects.toThrow()
  })

  test("with a sandbox spy whose run throws every method completes and sandbox.run is never called", async () => {
    const sandbox = {
      run: vi.fn(async () => {
        throw new Error("the sandbox is not for the check")
      }),
    }
    const { fetcher } = rest((_m, path) =>
      path.includes("compare")
        ? { files: [] }
        : path.includes("matching-refs")
          ? []
          : path.includes("/git/ref/")
            ? { object: { sha: SHA(1) } }
            : { default_branch: "main" },
    )
    // The dependency type has no sandbox (tests/types/push-check.test-d.ts); handed one anyway, the
    // check never touches it.
    const gh = createPushCheckGitHub({
      fetch: fetcher,
      mint,
      repo: "acme/widgets",
      sandbox,
    } as never)
    await gh.defaultBranch()
    await gh.listRefs()
    await gh.branchTip("agent/x")
    await gh.compareFiles("main", SHA(1))
    await gh.deleteRef({ kind: "heads", name: "agent/x" })
    expect(sandbox.run).not.toHaveBeenCalled()
  })
})
