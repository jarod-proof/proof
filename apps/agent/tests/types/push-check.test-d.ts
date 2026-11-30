import { describe, expectTypeOf, test } from "vitest"
import type { RuntimeSandboxSession } from "eve/sandbox"
import type { LeaseSandbox, MintDependencies } from "#lib/github/lease.js"
import type { PushCheckGitHub, PushCheckGitHubDeps } from "#lib/github/push-check.js"

/**
 * The check from outside the sandbox cannot reach the sandbox: its dependencies are a `fetch`, a
 * token minter and the repository, and its GitHub has five methods, none of which takes a sandbox.
 */
describe("the push check's contract", () => {
  test("createPushCheckGitHub's dependencies have no sandbox", () => {
    expectTypeOf<keyof PushCheckGitHubDeps>().toEqualTypeOf<
      "fetch" | "mint" | "mintDependencies" | "repo"
    >()
    expectTypeOf<PushCheckGitHubDeps["mintDependencies"]>().toEqualTypeOf<
      MintDependencies | undefined
    >()
  })

  test("the PushCheckGitHub the check reads is five methods and nothing else", () => {
    expectTypeOf<keyof PushCheckGitHub>().toEqualTypeOf<
      "branchTip" | "compareFiles" | "defaultBranch" | "deleteRef" | "listRefs"
    >()
  })
})

describe("the sandbox handle a push is made with", () => {
  test("what ctx.getSandbox(environment) returns (a RuntimeSandboxSession) has stop(), and the lease's slice of it does not need one", () => {
    expectTypeOf<RuntimeSandboxSession["stop"]>().toEqualTypeOf<() => Promise<void>>()
    // The widened parameter of runPush accepts every handle that only had the lease's four members.
    expectTypeOf<
      LeaseSandbox & { readonly stop?: () => Promise<void> }
    >().toMatchTypeOf<LeaseSandbox>()
    expectTypeOf<LeaseSandbox>().toMatchTypeOf<
      LeaseSandbox & { readonly stop?: () => Promise<void> }
    >()
  })
})
