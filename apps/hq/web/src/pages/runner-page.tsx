import type { ReactNode } from "react"

import {
  HARD_CEILING,
  LEVELS,
  levelIndex,
  type Level,
  type NotificationChannel,
  type NotificationEvent,
  type SignalClass,
  SIGNAL_CLASSES,
} from "../../../src/policy/constants"
import type {
  AutonomyPolicyView,
  FactoryStatus,
  Policy,
  PolicyChangeView,
  PolicyConfigView,
  ViolationView,
} from "../api/schemas"
import { AutonomyTable } from "../components/autonomy-table"
import { BudgetFields, ReserveField } from "../components/budget-fields"
import { NotificationRules } from "../components/notification-rules"
import { PageHeader } from "../components/page-header"
import { PolicyBar } from "../components/policy-bar"
import { PolicyChangeLog } from "../components/policy-change-log"
import { SandboxTools } from "../components/sandbox-tools"
import { Section } from "../components/section"
import { TierEditor } from "../components/tier-editor"
import { ViolationList } from "../components/violation-list"
import { LEVEL_LABELS, strayViolations, violationsOf } from "../lib/policy-draft"
import { ago } from "../lib/relative-time"

export const RUNNER_TITLE = "Runner and policy"
export const RUNNER_SUBTITLE = "what runs on your machine, and how much freedom it has"

/** The screen's header; the kill switch sits in it (a founder-only control, passed in by its owner). */
export function RunnerHeader({ pauseControl }: { pauseControl?: ReactNode }) {
  return <PageHeader title={RUNNER_TITLE} subtitle={RUNNER_SUBTITLE} actions={pauseControl} />
}

/** `2026-11-17 08:00 UTC`: a fixed zone, so the screen reads the same everywhere. */
function at(iso: string): string {
  return `${iso.slice(0, 16).replace("T", " ")} UTC`
}

const usd = (amount: number) => `$${amount.toFixed(2)}`
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`

/** The same percent as the sidebar's runner card (components/runner-card.tsx): remaining of cap plus grants. */
function capLeftPercent(allowance: FactoryStatus["allowance"]): number {
  const total = allowance.capUsd + allowance.grantedUsd
  if (total <= 0) return 0
  return Math.min(100, Math.max(0, Math.round((allowance.remainingUsd / total) * 100)))
}

function Card({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-card p-4">
      {children}
    </div>
  )
}

/** A label and its value on one line; the value wraps, never pushes the page wide. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap justify-between gap-x-3 gap-y-0.5 text-[13px]">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="m-0 min-w-0 text-right font-mono text-xs wrap-anywhere text-foreground">
        {children}
      </dd>
    </div>
  )
}

/** A limit written in code: the label above its value, read-only, with what it would take to change it. */
function Pinned({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 text-[13px]">
      <dt className="font-medium text-foreground">{label}</dt>
      <dd className="m-0 min-w-0 text-xs leading-normal wrap-anywhere text-soft">{children}</dd>
    </div>
  )
}

const IN_CODE = "set in code, needs a founder decision record"

function LocalRunner({ status }: { status: FactoryStatus }) {
  return (
    <Card>
      <Section id="runner-local" title="Local runner">
        <dl className="m-0 flex flex-col gap-2.5">
          <Fact label="Runner status">Not reported</Fact>
        </dl>
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {status.runners.map((runner) => (
            <li
              key={runner.runner}
              className="flex min-w-0 flex-col gap-0.5 rounded-control border border-border bg-muted p-3"
            >
              <span className="font-mono text-xs font-medium text-foreground">{runner.runner}</span>
              <span className="text-xs text-soft wrap-anywhere">
                Last run{" "}
                {runner.lastStartedAt ? (
                  <time dateTime={runner.lastStartedAt}>
                    {at(runner.lastStartedAt)} · {ago(runner.lastStartedAt, status.now)}
                  </time>
                ) : (
                  "none yet"
                )}
              </span>
              <span className="text-xs text-soft">
                Outcome {runner.lastOutcome ?? "not recorded"}
              </span>
            </li>
          ))}
        </ul>
        <div className="flex flex-col gap-1.5">
          <span className="text-xs text-muted-foreground">Slots</span>
          <span className="flex min-h-touch items-center justify-center rounded-control border border-input font-mono text-[11px] text-faint">
            not reported
          </span>
        </div>
      </Section>
    </Card>
  )
}

function PlanHeadroom({
  allowance,
  reserve,
  onReserve,
  enforcement,
  violations,
}: {
  allowance: FactoryStatus["allowance"]
  reserve: number
  onReserve(next: number): void
  enforcement: AutonomyPolicyView["enforcement"]["headroomReserve"]
  violations: readonly ViolationView[]
}) {
  const percent = capLeftPercent(allowance)
  const total = allowance.capUsd + allowance.grantedUsd
  return (
    <Card>
      <Section id="runner-headroom" title="Plan headroom">
        <span id="runner-headroom-label" className="text-xs text-muted-foreground">
          Eve spend cap, not your Claude plan
        </span>
        <progress
          aria-labelledby="runner-headroom-label"
          value={percent}
          max={100}
          className="h-2.5 w-full appearance-none overflow-hidden rounded-[5px] bg-track [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-track [&::-webkit-progress-value]:bg-primary"
        />
        <div className="flex flex-wrap justify-between gap-x-3 gap-y-0.5 font-mono text-xs">
          <span className="text-foreground">{percent}% left</span>
          <span className="text-soft">
            {usd(allowance.remainingUsd)} left of {usd(total)} on {allowance.day}
          </span>
        </div>
        <p className="m-0 text-xs leading-normal text-muted-foreground">
          hq counts the Eve spend cap; Claude plan quota has no API, so no plan figure is shown.
        </p>
        <ReserveField
          value={reserve}
          onChange={onReserve}
          enforcement={enforcement}
          violations={violations}
        />
      </Section>
    </Card>
  )
}

function Heartbeat({
  value,
  onChange,
  enforcement,
  violations,
}: {
  value: PolicyConfigView["notifications"]
  onChange(event: NotificationEvent, channel: NotificationChannel): void
  enforcement: AutonomyPolicyView["enforcement"]["notifications"]
  violations: readonly ViolationView[]
}) {
  return (
    <Card>
      <Section id="runner-beat" title="Heartbeat and notifications">
        <dl className="m-0 flex flex-col gap-2.5">
          <Fact label="Heartbeat">Not reported</Fact>
        </dl>
        <NotificationRules
          value={value}
          onChange={onChange}
          enforcement={enforcement}
          violations={violations}
        />
      </Section>
    </Card>
  )
}

function Budgets({
  autonomy,
  draft,
  onAttempts,
  violations,
}: {
  autonomy: AutonomyPolicyView
  draft: PolicyConfigView
  onAttempts(next: PolicyConfigView["attempts"]): void
  violations: readonly ViolationView[]
}) {
  return (
    <Card>
      <Section id="runner-budgets" title="Budgets per attempt">
        <BudgetFields
          value={draft.attempts}
          savedPerItem={autonomy.policy.attempts.perItem}
          onChange={onAttempts}
          enforcement={autonomy.enforcement}
          violations={violations}
        />
      </Section>
    </Card>
  )
}

function ApprovalRules({ policy }: { policy: Policy }) {
  const { spend } = policy
  return (
    <Card>
      <Section
        id="runner-rules"
        title="Approval rules today"
        description="What hq enforces now. None of it can be set from here."
      >
        <dl className="m-0 flex flex-col gap-2.5">
          <Fact label="Daily Eve spend cap">{usd(spend.dailyCapUsd)}</Fact>
          <Fact label="Largest grant request">{usd(spend.maxGrantRequestUsd)}</Fact>
          <Fact label="Grant requests per day">{spend.maxGrantRequestsPerDay}</Fact>
          <Fact label="Slack daily grant cap">{usd(spend.slackDailyGrantCapUsd)}</Fact>
          <Fact label="Stale hold">{plural(spend.staleHoldMinutes, "minute")}</Fact>
          <Fact label="Granted today">{usd(spend.grantedTodayUsd)}</Fact>
          <Fact label="Founders">{policy.founders}</Fact>
        </dl>
        <p className="m-0 text-[13px] leading-normal text-soft">
          Only a signed-in founder decides a proposal or grants spend; keys and agents can only
          propose.
        </p>
        <div className="flex flex-col gap-1.5">
          <span className="text-xs text-muted-foreground">
            Actions only a signed-in person can take
          </span>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {policy.approvals.personOnly.map((rule) => (
              <li key={rule.resource} className="font-mono text-xs wrap-anywhere text-soft">
                {rule.resource} · {rule.actions.join(", ")}
              </li>
            ))}
          </ul>
        </div>
      </Section>
    </Card>
  )
}

function Autonomy({
  autonomy,
  draft,
  onLevel,
  violations,
}: {
  autonomy: AutonomyPolicyView
  draft: PolicyConfigView
  onLevel(cls: SignalClass, level: Level): void
  violations: readonly ViolationView[]
}) {
  return (
    <Card>
      <Section id="runner-autonomy" title="Autonomy by signal class">
        <AutonomyTable
          value={draft.autonomy}
          saved={autonomy.policy.autonomy}
          onChange={onLevel}
          decisions={autonomy.decisions}
          effective={autonomy.effective}
          enforcement={autonomy.enforcement.autonomy}
          violations={violations}
        />
      </Section>
    </Card>
  )
}

/** What a founder's decision allows, read from hq: never a switch on this screen. */
function decidedText(allowed: boolean, on: boolean, extra: string): string {
  return allowed
    ? `${on ? "On" : "Off"}: allowed by a founder decision, set in code. ${extra}`
    : `Off: ${IN_CODE}. ${extra}`
}

function Limits({ autonomy }: { autonomy: AutonomyPolicyView }) {
  const { decisions, policy } = autonomy
  const highest = SIGNAL_CLASSES.map((cls) => {
    const cap =
      levelIndex(decisions.levelCeiling[cls]) < levelIndex(HARD_CEILING[cls])
        ? decisions.levelCeiling[cls]
        : HARD_CEILING[cls]
    return levelIndex(cap)
  }).reduce((a, b) => Math.max(a, b), 0)
  const top = LEVELS[highest] ?? "observe"
  return (
    <Card>
      <Section
        id="runner-limits"
        title="Limits set in code"
        description="What the founders decided lives in code. None of it can be set from this screen."
      >
        <dl className="m-0 flex flex-col gap-3">
          <Pinned label="Highest level">
            {`${LEVEL_LABELS[top]}. Readiness setup is capped at ${LEVEL_LABELS[HARD_CEILING.readiness_setup]} whatever is decided; ${IN_CODE}.`}
          </Pinned>
          <Pinned label="Agents start work on their own">
            {decidedText(
              decisions.autoDispatch,
              policy.flags.autoDispatch,
              "A founder starts every attempt until then.",
            )}
          </Pinned>
          <Pinned label="Auto-merge">
            {decidedText(
              decisions.autoMerge,
              policy.flags.autoMergeByPolicy,
              `Largest diff for auto-merge: ${policy.autoMerge.maxDiffLines} lines, inert while it is off.`,
            )}
          </Pinned>
          <Pinned label="Default answer after a timeout">
            {decidedText(
              decisions.defaultAfterTimeout,
              policy.flags.defaultAfterTimeout,
              `After ${policy.flags.defaultAfterMinutes} minutes, inert while it is off.`,
            )}
          </Pinned>
          <Pinned label="Merge executor">{`Off: not built; ${IN_CODE}.`}</Pinned>
        </dl>
      </Section>
    </Card>
  )
}

function Tiers({
  autonomy,
  draft,
  onTiers,
  violations,
}: {
  autonomy: AutonomyPolicyView
  draft: PolicyConfigView
  onTiers(next: PolicyConfigView["tiers"]): void
  violations: readonly ViolationView[]
}) {
  return (
    <Card>
      <Section id="runner-tiers" title="Tests and gates by blast radius">
        <TierEditor
          value={draft.tiers}
          onChange={onTiers}
          neverAutoMerge={autonomy.neverAutoMerge}
          violations={violations}
        />
      </Section>
    </Card>
  )
}

function Sandbox({
  value,
  onChange,
  enforcement,
  violations,
}: {
  value: string[]
  onChange(next: string[]): void
  enforcement: AutonomyPolicyView["enforcement"]["sandboxTools"]
  violations: readonly ViolationView[]
}) {
  return (
    <Card>
      <Section id="runner-sandbox" title="Sandbox for every attempt">
        <SandboxTools
          value={value}
          onChange={onChange}
          enforcement={enforcement}
          violations={violations}
        />
      </Section>
    </Card>
  )
}

export interface RunnerPageProps {
  status: FactoryStatus
  policy: Policy
  /** `get_autonomy_policy`: the saved policy, what the founders decided, what hq enforces. */
  autonomy: AutonomyPolicyView
  /** The saved versions, newest first; `null` while the log loads (or failed, with `changesFailed`). */
  changes: PolicyChangeView[] | null
  changesFailed?: boolean
  /** The policy being edited. Equal to the saved one while nothing is edited. */
  draft: PolicyConfigView
  onDraft(next: PolicyConfigView): void
  /** Every field hq (or the screen's own bounds) will not accept, by path. */
  violations: ViolationView[]
  dirty: boolean
  /** hq is still looking at the latest edit. */
  checking: boolean
  /** hq could not be asked about the latest edit: Save stays possible, hq checks again at the save. */
  checkFailed?: boolean
  saving: boolean
  /** hq's refusal of the last save, in its own words. */
  saveError: string | null
  /** The last save met a policy that changed since the draft began. */
  conflict: boolean
  /** The line a successful save returned. */
  notice?: string | null
  onSave(note?: string): void
  onDiscard(): void
  onReload(): void
  /** The kill switch, hosted in the header (its owner reads hq's status for it). */
  pauseControl: ReactNode
}

/**
 * Runner and policy. What hq knows (the three runners, the Eve cap, what it enforces) is shown;
 * everything else is a control that edits the draft, and only the draft: nothing is sent until a
 * founder presses Save changes in the bar, and hq judges the whole policy again at that save. What
 * the founders decided is shown as it is, read-only, with the words that say how it changes.
 */
export function RunnerPage({
  status,
  policy,
  autonomy,
  changes,
  changesFailed = false,
  draft,
  onDraft,
  violations,
  dirty,
  checking,
  checkFailed = false,
  saving,
  saveError,
  conflict,
  notice = null,
  onSave,
  onDiscard,
  onReload,
  pauseControl,
}: RunnerPageProps) {
  const enforcement = autonomy.enforcement
  const stray = strayViolations(violations)
  const showBar = dirty || saving || saveError !== null || conflict
  return (
    <>
      <RunnerHeader pauseControl={pauseControl} />
      {notice ? (
        <output className="m-0 block text-sm text-success wrap-anywhere">{notice}</output>
      ) : null}
      <fieldset
        aria-label="Policy editor"
        disabled={saving}
        className="m-0 flex min-w-0 flex-wrap items-start gap-4 border-0 p-0"
      >
        <div className="flex min-w-0 flex-[1_1_380px] flex-col gap-4">
          <LocalRunner status={status} />
          <PlanHeadroom
            allowance={status.allowance}
            reserve={draft.headroomReservePercent}
            onReserve={(next) => onDraft({ ...draft, headroomReservePercent: next })}
            enforcement={enforcement.headroomReserve}
            violations={violationsOf(violations, "reserve")}
          />
          <Heartbeat
            value={draft.notifications}
            onChange={(event, channel) =>
              onDraft({ ...draft, notifications: { ...draft.notifications, [event]: channel } })
            }
            enforcement={enforcement.notifications}
            violations={violationsOf(violations, "notifications")}
          />
          <Budgets
            autonomy={autonomy}
            draft={draft}
            onAttempts={(attempts) => onDraft({ ...draft, attempts })}
            violations={violationsOf(violations, "budgets")}
          />
        </div>
        <div className="flex min-w-0 flex-[2_1_520px] flex-col gap-4">
          <ApprovalRules policy={policy} />
          <Autonomy
            autonomy={autonomy}
            draft={draft}
            onLevel={(cls, level) =>
              onDraft({ ...draft, autonomy: { ...draft.autonomy, [cls]: level } })
            }
            violations={violationsOf(violations, "autonomy")}
          />
          <Limits autonomy={autonomy} />
          <Tiers
            autonomy={autonomy}
            draft={draft}
            onTiers={(tiers) => onDraft({ ...draft, tiers })}
            violations={violationsOf(violations, "tiers")}
          />
          <Sandbox
            value={draft.sandboxTools}
            onChange={(sandboxTools) => onDraft({ ...draft, sandboxTools })}
            enforcement={enforcement.sandboxTools}
            violations={violationsOf(violations, "sandbox")}
          />
          <Card>
            <Section id="runner-log" title="Change log">
              <PolicyChangeLog changes={changes} failed={changesFailed} now={status.now} />
            </Section>
          </Card>
        </div>
      </fieldset>
      {showBar ? (
        <PolicyBar
          saving={saving}
          canSave={!checking && violations.length === 0 && !conflict}
          checking={checking}
          problems={violations.length}
          error={saveError}
          conflict={conflict}
          onSave={onSave}
          onDiscard={onDiscard}
          onReload={onReload}
        >
          <ViolationList violations={stray} />
          {checkFailed ? (
            <p className="m-0 text-xs text-faint">
              Could not check with hq. hq checks the whole policy again when you save.
            </p>
          ) : null}
        </PolicyBar>
      ) : null}
    </>
  )
}
