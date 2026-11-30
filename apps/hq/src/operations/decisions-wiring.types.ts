// Type-level checks (pnpm typecheck runs them; nothing imports this file and nothing calls the
// function): what the founders decided is not a dependency of the operations and not an option of the
// app, so a `decisions` key on either is a compile error.
import type { HqAppOptions } from "../app"
import type { HqDeps } from "./index"

export function decisionsIsNotADependency(base: HqDeps, options: HqAppOptions) {
  const deps: HqDeps = {
    ...base,
    // @ts-expect-error decisions is not a dependency of the operations
    decisions: { levelCeiling: {} },
  }
  const app: HqAppOptions = {
    ...options,
    // @ts-expect-error decisions is not an option of the app
    decisions: { levelCeiling: {} },
  }
  return [deps, app]
}
