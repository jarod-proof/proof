import { Button } from "@proof/ui/components/ui/button"
import { useRef, useState } from "react"

import { LIVE_EXPERIMENT_STATUSES } from "../../../src/tuning/constants"
import type { HqError } from "../api/errors"

import type {
  ExperimentDraftInput,
  ExperimentView,
  PolicyConfigView,
  ReplayReport,
  TuningView,
  ViolationView,
} from "../api/schemas"
import { decisionText, ExperimentCard } from "../components/experiment-card"
import { LadderList } from "../components/ladder-list"
import { LoopStrip } from "../components/loop-strip"
import { NewExperimentForm } from "../components/new-experiment-form"
import { PageHeader } from "../components/page-header"
import { type ExperimentByVersion, PolicyChangeLog } from "../components/policy-change-log"
import { Section } from "../components/section"
import { EmptyState, ErrorBlock } from "../components/states"
import { TunerProposalCard } from "../components/tuner-proposal-card"

export interface TuningPageProps {
  view: TuningView
  /** The saved policy the form starts from; `null` while it loads. */
  policy: PolicyConfigView | null
  /** The policy read failed: the form says so, with a retry, instead of waiting for it. */
  policyError?: HqError | null
  onRetryPolicy?(): void
  /** The policy as it is now (a read), asked again when a draft is sent; unset, `policy` is used. */
  onFreshPolicy?(): Promise<PolicyConfigView>
  /** One POST; resolves `true` when the experiment was created. */
  onCreate(input: ExperimentDraftInput): Promise<boolean | undefined | void>
  onDecideExperiment(experimentId: string, decision: "keep" | "revert"): Promise<unknown> | void
  onDecideProposal(
    proposalId: string,
    decision: "start" | "promote" | "decline",
  ): Promise<unknown> | void
  /** A dry run on past incidents (writes nothing). */
  onReplay(changes: { path: string; after: unknown }[], days?: number): Promise<ReplayReport>
  /** hq's own check of a whole policy (a read). */
  onValidate(policy: PolicyConfigView): Promise<{ ok: boolean; violations: ViolationView[] }>
  /** The key of the write on its way, or null: while it is not null no founder button can be pressed. */
  pending: string | null
  /** hq's answer to the last refused write. */
  error: string | null
  /** The line the last successful write returned. */
  notice?: string | null
}

const isLive = (e: ExperimentView) => LIVE_EXPERIMENT_STATUSES.some((s) => s === e.status)

/** What the change log says of the experiment a version belongs to. */
function resultOf(status: string, experiment: ExperimentView | undefined): string {
  switch (status) {
    case "running":
      return "Trial running"
    case "kept":
      return "Kept"
    case "reverted":
      return experiment?.decision?.startsWith("reverted_")
        ? decisionText(experiment.decision)
        : "Reverted"
    case "awaiting_founder":
      return "Waiting for a founder"
    case "revert_failed":
      return "Revert failed: a founder has to act"
    case "superseded":
      return "Superseded by a founder's edit"
    default:
      return status
  }
}

/**
 * The Tuning screen. It shows what hq says and offers a founder's decisions as buttons, each one
 * POST after its confirmation (anything that widens asks twice). The page decides nothing and
 * writes nothing on its own; a refused write leaves everything as it was.
 */
export function TuningPage({
  view,
  policy,
  policyError = null,
  onRetryPolicy,
  onFreshPolicy,
  onCreate,
  onDecideExperiment,
  onDecideProposal,
  onReplay,
  onValidate,
  pending,
  error,
  notice = null,
}: TuningPageProps) {
  const [formOpen, setFormOpen] = useState(false)
  const [replayRequest, setReplayRequest] = useState(0)
  // One decision at a time, decided synchronously: a second click of the same tick is dropped.
  const inFlight = useRef(false)
  const once = (send: () => Promise<unknown> | void) => {
    if (inFlight.current) return
    inFlight.current = true
    let result: Promise<unknown> | void
    try {
      result = send()
    } catch (thrown) {
      inFlight.current = false
      throw thrown
    }
    void Promise.resolve(result)
      .catch(() => undefined)
      .finally(() => {
        inFlight.current = false
      })
  }
  const busy = pending !== null

  const live = view.experiments.filter(isLive)
  const finished = view.experiments.filter((e) => !isLive(e))

  const experimentByVersion: ExperimentByVersion = {}
  for (const entry of view.changeLog) {
    if (!entry.experiment) continue
    const full = view.experiments.find((e) => e.id === entry.experiment?.id)
    experimentByVersion[entry.version] = {
      number: entry.experiment.number,
      title: entry.experiment.title,
      status: resultOf(entry.experiment.status, full),
    }
  }

  const openForm = () => setFormOpen(true)

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <PageHeader
        title="Tuning"
        subtitle="every knob is versioned config, every change is an experiment"
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              className="min-h-touch border-input px-4"
              onClick={() => {
                openForm()
                setReplayRequest((n) => n + 1)
              }}
            >
              Replay past incidents
            </Button>
            <Button
              type="button"
              className="min-h-touch px-4"
              aria-expanded={formOpen}
              onClick={() => setFormOpen((open) => !open)}
            >
              New experiment
            </Button>
          </>
        }
      />
      {error ? (
        <div
          role="alert"
          className="rounded-card border border-border bg-card p-3.5 text-sm text-destructive wrap-anywhere"
        >
          {error}
        </div>
      ) : null}
      {notice ? (
        <output className="block rounded-card border border-border bg-muted p-3.5 text-sm text-soft wrap-anywhere">
          {notice}
        </output>
      ) : null}
      {formOpen ? (
        policy ? (
          <NewExperimentForm
            policy={policy}
            experimentPaths={view.experimentPaths}
            replayRequest={replayRequest}
            onCreate={onCreate}
            onReplay={(changes) => onReplay(changes)}
            onValidate={onValidate}
            onFreshPolicy={onFreshPolicy}
            onCreated={() => setFormOpen(false)}
          />
        ) : policyError ? (
          <ErrorBlock error={policyError} onRetry={onRetryPolicy} />
        ) : (
          <EmptyState title="Loading the policy" description="The form opens once it is read." />
        )
      ) : null}
      <LoopStrip />
      <Section id="running" title="Running experiments">
        {view.experiments.length === 0 ? (
          <EmptyState
            title="No experiments yet"
            description="Start one with New experiment, or from a proposal below."
          />
        ) : live.length === 0 ? (
          <EmptyState title="Nothing is running" />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {live.map((e) => (
              <li key={e.id} className="min-w-0">
                <ExperimentCard
                  e={e}
                  pending={busy}
                  onDecide={(decision) => once(() => onDecideExperiment(e.id, decision))}
                />
              </li>
            ))}
          </ul>
        )}
      </Section>
      {finished.length > 0 ? (
        <Section id="finished" title="Finished experiments">
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {finished.map((e) => (
              <li key={e.id} className="min-w-0">
                <ExperimentCard e={e} />
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      <Section
        id="proposed"
        title="Proposed by the tuner agent"
        description="drafted from the last 7 days of events"
      >
        {view.proposals.length === 0 ? (
          <EmptyState title="No proposals right now" />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {view.proposals.map((p) => {
              const cls = p.changes[0]?.path.split(".")[1]
              return (
                <li key={p.id} className="min-w-0">
                  <TunerProposalCard
                    p={p}
                    pending={busy}
                    ladder={
                      p.kind === "promotion" ? view.ladder.find((l) => l.cls === cls) : undefined
                    }
                    onReplay={() =>
                      onReplay(p.changes.map((c) => ({ path: c.path, after: c.after })))
                    }
                    onStart={() => once(() => onDecideProposal(p.id, "start"))}
                    onPromote={() => once(() => onDecideProposal(p.id, "promote"))}
                    onDecline={() => once(() => onDecideProposal(p.id, "decline"))}
                  />
                </li>
              )
            })}
          </ul>
        )}
      </Section>
      <Section
        id="ladder"
        title="Earned autonomy"
        description="Freedom goes up on evidence and comes back down on reopens."
      >
        <LadderList entries={view.ladder} />
      </Section>
      <Section id="changelog" title="Change log">
        <PolicyChangeLog
          changes={view.changeLog}
          now={view.now}
          experimentByVersion={experimentByVersion}
        />
      </Section>
    </div>
  )
}
