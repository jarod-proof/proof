import { Button } from "@proof/ui/components/ui/button"
import type { ReactNode } from "react"

import type { RepoReadinessView, SetupReply } from "../api/schemas"
import { CheckGroup } from "../components/check-group"
import { PageHeader } from "../components/page-header"
import { Section } from "../components/section"
import { SetupList } from "../components/setup-list"
import { EmptyState } from "../components/states"
import { UnlockList } from "../components/unlock-list"
import { biggestGap, probeIsStale, UNLOCK_LABELS, unlockedLevel } from "../lib/readiness-view"
import { ago } from "../lib/relative-time"

export const READINESS_TITLE = "Readiness"
export const READINESS_SUBTITLE = "can the factory safely work in this repo?"

/** The write key of the probe request (the page's other keys come from `lib/readiness-view`). */
export const PROBE_KEY = "probe"

const STATUS_WORD = { missing: "Missing", partial: "Partial", unknown: "Unknown", pass: "Pass" }

/** The screen's header (also shown while the screen loads, and when hq answered with an error). */
export function ReadinessHeader() {
  return <PageHeader title={READINESS_TITLE} subtitle={READINESS_SUBTITLE} />
}

function Tile({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="flex min-w-0 flex-[1_1_200px] flex-col gap-1 rounded-card border border-border bg-card p-3.5">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-lg font-semibold text-foreground wrap-anywhere">{value}</span>
      <span className="text-xs text-soft wrap-anywhere">{note}</span>
    </div>
  )
}

/**
 * Readiness: can the factory safely work in this repo? Everything shown is hq's recorded evidence
 * (probe results and founder attestations) and every string of it is plain text. The page keeps no
 * state of its own and sends nothing by itself: each control calls its owner once.
 */
export function ReadinessPage({
  repos,
  activeRepo,
  onRepo,
  onAttest,
  onProbe,
  onSetup,
  pending,
  errors,
  now,
  briefs,
  notice,
}: {
  repos: RepoReadinessView[]
  activeRepo: string
  onRepo(repo: string): void
  onAttest(checkId: string, note: string): void
  onProbe(): void
  onSetup(input: { checkId: string; journeyId: string | null }): void
  /** The key of the write on its way, or null. While it is not null nothing else is sent. */
  pending: string | null
  /** hq's refusal of each write, by key. */
  errors: Record<string, string>
  /** hq's own clock: ages and staleness never depend on the browser's. */
  now: string
  /** The setup requests this page made, by setup key. */
  briefs: Record<string, SetupReply>
  /** The line the last successful write returned. */
  notice?: string | null
}): ReactNode {
  const repo = repos.find((r) => r.repo === activeRepo) ?? repos[0]
  if (repo === undefined) {
    return (
      <div className="flex min-w-0 flex-col gap-5">
        <ReadinessHeader />
        <EmptyState
          title="hq knows no repo yet"
          description="A repo shows up here once hq has a work item or a probe request for it."
        />
      </div>
    )
  }

  const checks = repo.groups.flatMap((group) => group.checks)
  const names = Object.fromEntries(checks.map((check) => [check.id, check.name]))
  const unlocked = unlockedLevel(repo.unlocks)
  const gap = biggestGap(repo.groups)
  const stale = repo.probedAt !== null && probeIsStale(repo.probedAt, now)
  const requested = repo.probeRequestedAt

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <ReadinessHeader />

      {repos.length > 1 ? (
        <fieldset className="m-0 flex min-w-0 flex-wrap gap-2 border-0 p-0">
          <legend className="sr-only">Repo</legend>
          {repos.map((r) => (
            <Button
              key={r.repo}
              type="button"
              variant={r.repo === repo.repo ? "default" : "outline"}
              aria-pressed={r.repo === repo.repo}
              className="min-h-touch max-w-full px-4 wrap-anywhere"
              onClick={() => onRepo(r.repo)}
            >
              {`${r.repo} · ${r.passing} of ${r.total}`}
            </Button>
          ))}
        </fieldset>
      ) : null}

      <section
        aria-label="Probe status"
        className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-card p-3.5"
      >
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="font-mono text-xs text-soft">{repo.repo}</span>
          {repo.probedAt === null ? (
            <span className="text-sm text-soft">No probe has run yet</span>
          ) : (
            <span className="text-sm text-soft">{`Last probed ${ago(repo.probedAt, now)}`}</span>
          )}
          {stale ? <span className="text-xs font-bold text-solar">STALE</span> : null}
        </div>
        {stale ? (
          <p className="m-0 text-xs text-solar">
            This probe is older than a day. Probes run about daily, so these checks may be out of
            date.
          </p>
        ) : null}
        {requested ? (
          <p className="m-0 text-xs text-soft">{`Re-run requested ${ago(requested, now)}; not run yet`}</p>
        ) : null}
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="outline"
            className="min-h-touch border-input px-4"
            disabled={pending !== null || requested !== null}
            onClick={onProbe}
          >
            Re-run checks
          </Button>
          <span className="text-xs text-faint">Runs at the next scheduled probe</span>
        </div>
        {errors[PROBE_KEY] ? (
          <p role="alert" className="m-0 text-xs text-destructive wrap-anywhere">
            {errors[PROBE_KEY]}
          </p>
        ) : null}
      </section>

      {notice ? (
        <output
          aria-label="Last action"
          className="block rounded-card border border-border bg-card p-3 text-sm text-soft wrap-anywhere"
        >
          {notice}
        </output>
      ) : null}

      <div className="flex min-w-0 flex-wrap gap-3">
        <Tile
          label="Checks passing"
          value={`${repo.passing} of ${repo.total}`}
          note="Probe passes and attestations that have not run out."
        />
        <Tile
          label="Autonomy unlocked"
          value={unlocked ? UNLOCK_LABELS[unlocked.level] : "Not reported"}
          note="Readiness is evidence only: a founder's policy decides what an agent may do."
        />
        <Tile
          label="Biggest gap"
          value={gap ? gap.name : "None found"}
          note={
            gap
              ? `${STATUS_WORD[gap.status]}${gap.status === "unknown" ? ": not probed yet" : ""}`
              : "Every check passes."
          }
        />
      </div>

      <div className="flex min-w-0 flex-col gap-5">
        {repo.groups.map((group) => (
          <CheckGroup
            key={group.id}
            group={group}
            now={now}
            pending={pending}
            errors={errors}
            onAttest={onAttest}
          />
        ))}
      </div>

      <Section
        id="unlocks"
        title="What readiness unlocks"
        description="Autonomy depends on the repo, not only the signal."
      >
        <UnlockList unlocks={repo.unlocks} names={names} />
      </Section>

      <Section id="setup" title="Setup agent">
        <SetupList
          setups={repo.setups}
          briefs={briefs}
          pending={pending}
          errors={errors}
          onSetup={onSetup}
        />
      </Section>
    </div>
  )
}
