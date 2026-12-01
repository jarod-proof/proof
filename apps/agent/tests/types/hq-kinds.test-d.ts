import { describe, expectTypeOf, test } from "vitest"
import type { EntryKind, ProposeEntryInput } from "#lib/hq/client.js"

describe("the entry kinds in the agent's client", () => {
  test("EntryKind reads six kinds, and a proposal may name only the five that are not specs", () => {
    expectTypeOf<EntryKind>().toEqualTypeOf<
      "fact" | "voice" | "decision" | "playbook" | "customer" | "spec"
    >()
    expectTypeOf<ProposeEntryInput["kind"]>().toEqualTypeOf<
      "fact" | "voice" | "decision" | "playbook" | "customer"
    >()
  })
})
