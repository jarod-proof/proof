// Type-level checks (pnpm typecheck runs them; nothing imports this file and nothing calls the
// function): a founder's save carries no actor and no system field, so a save that does is a
// compile error. The system form is `SystemSave`, which no operation builds.
import type { FounderSave } from "./policy"

export function aFounderSaveHasNoActorAndNoSystem(base: Omit<FounderSave, "actor" | "system">) {
  const plain: FounderSave = { ...base }
  const withActor: FounderSave = {
    ...base,
    // @ts-expect-error a founder form takes no actor
    actor: { type: "system", id: "system:tuning" },
  }
  const withSystem: FounderSave = {
    ...base,
    // @ts-expect-error a founder form takes no system field
    system: { kind: "narrow", changes: [] },
  }
  return [plain, withActor, withSystem]
}
