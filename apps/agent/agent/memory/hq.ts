import { defineMemory } from "eve/memory"
import { appBotLogin, designGitHubFromEnv } from "../lib/design/github.js"
import { hqFromEnv } from "../lib/hq/env.js"
import { hqMemory } from "../lib/memory/hq.js"
import { sessionSpendStore } from "../lib/spend/state.js"

/**
 * The `hq` memory slot: the org's brain. Recalled every turn from hq's search; written only through
 * proposals (`hq__propose_entry`, `hq__propose_spec_refinement`), each a pending proposal for a
 * founder (the trust rule). It also mounts the work tools the skills use for spec refinements and
 * designs (`hq/hq-work.ts`). eve's built-in file memory is not used.
 */
export default defineMemory({
  description:
    "The org's brain in hq: facts, voice, decisions, playbooks, customers and specs. Read-only for you; " +
    "to change it, propose an entry (or a spec refinement) and a founder decides.",
  provider: hqMemory({
    hq: hqFromEnv,
    // Read-only: `repo-read` on the factory repository, minted strict when a draft is recorded.
    github: designGitHubFromEnv,
    // The App's own login, never `resolveBotName()`'s persona-capable mention name.
    botLogin: appBotLogin,
    runId: () => {
      try {
        return sessionSpendStore.get().runId ?? undefined
      } catch {
        return undefined
      }
    },
  }),
  scope: "org",
})
