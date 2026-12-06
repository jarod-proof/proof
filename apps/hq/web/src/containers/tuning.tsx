import { useQuery } from "@tanstack/react-query"
import { useState } from "react"

import { HqError } from "../api/errors"
import { hqKeys, invalidateAfterTuningMutation } from "../api/query-keys"
import type { ExperimentDraftInput, PolicyConfigView } from "../api/schemas"
import { ErrorBlock, LoadingBlock } from "../components/states"
import { useHq } from "../lib/use-hq"
import { useOneWrite } from "../lib/use-one-write"
import { PageHeader } from "../components/page-header"
import { TuningPage } from "../pages/tuning-page"

const asHqError = (error: unknown) =>
  error instanceof HqError
    ? error
    : new HqError({ kind: "server", status: 0, message: "unexpected" })

const Header = () => (
  <PageHeader
    title="Tuning"
    subtitle="every knob is versioned config, every change is an experiment"
  />
)

/**
 * The Tuning screen. Reads `get_tuning` and the saved policy and writes only on a founder's button:
 * one POST per decision, never retried, never concurrent (the one-write lock), and the screen reads
 * again after it (a refused one too) so nothing shows a widening hq did not make. A replay and the
 * policy check are reads.
 */
export function Tuning() {
  const { client, queryClient } = useHq()
  const view = useQuery({ queryKey: hqKeys.tuning(), queryFn: () => client.getTuning() })
  const policy = useQuery({
    queryKey: hqKeys.autonomyPolicy(),
    queryFn: () => client.getAutonomyPolicy(),
  })
  // The reads come again inside each write (`invalidateAfterTuningMutation`), so the lock itself
  // has nothing to refresh.
  const { pending, errors, notice, write } = useOneWrite({ queryClient, invalidate: [] })
  // The lock keeps an error until its own key is sent again, so the screen shows only the one of
  // the write the founder pressed last: an older refusal never sits beside a newer result.
  const [lastKey, setLastKey] = useState<string | null>(null)

  if (view.data === undefined) {
    return (
      <div className="flex min-w-0 flex-col gap-5">
        <Header />
        {view.isError ? (
          <ErrorBlock error={asHqError(view.error)} onRetry={() => void view.refetch()} />
        ) : (
          <LoadingBlock label="the tuning screen" />
        )}
      </div>
    )
  }

  /** One write: the answer's line, and the reads again whatever hq said. */
  const send = (key: string, call: () => Promise<string>) => {
    setLastKey(key)
    return write(key, async () => {
      try {
        return await call()
      } finally {
        await invalidateAfterTuningMutation(queryClient)
      }
    })
  }

  const error = lastKey === null ? null : (errors[lastKey] ?? null)

  return (
    <TuningPage
      view={view.data}
      policy={(policy.data?.policy as PolicyConfigView | undefined) ?? null}
      policyError={policy.isError ? asHqError(policy.error) : null}
      onRetryPolicy={() => void policy.refetch()}
      onFreshPolicy={async () => {
        // The classification of a change (widening or not) depends on the policy as it is now.
        const fresh = await queryClient.fetchQuery({
          queryKey: hqKeys.autonomyPolicy(),
          queryFn: () => client.getAutonomyPolicy(),
          staleTime: 0,
        })
        return fresh.policy as PolicyConfigView
      }}
      pending={pending}
      error={error}
      notice={notice}
      onCreate={async (input: ExperimentDraftInput) => {
        let created = false
        await send("experiment-create", async () => {
          const reply = await client.createExperiment(input)
          created = true
          return `Experiment #${reply.number} started.`
        })
        return created
      }}
      onDecideExperiment={async (experimentId, decision) => {
        const number = view.data.experiments.find((e) => e.id === experimentId)?.number
        await send(`experiment:${experimentId}`, async () => {
          await client.decideExperiment({ experimentId, decision })
          return `Experiment #${number} ${decision === "keep" ? "kept" : "reverted"}.`
        })
      }}
      onDecideProposal={async (proposalId, decision) => {
        await send(`proposal:${proposalId}`, async () => {
          const reply = await client.decideTuningProposal({ proposalId, decision })
          if (decision === "decline") return "Declined."
          if (decision === "promote") return "Promoted."
          return reply.experimentId ? "Experiment started." : "Started."
        })
      }}
      onReplay={(changes, days) =>
        client.replayPolicyChange({ changes, ...(days === undefined ? {} : { days }) })
      }
      onValidate={(next) => client.validateAutonomyPolicy(next)}
    />
  )
}
