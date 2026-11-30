import { SIGNAL_CLASSES, type Level, type SignalClass } from "../../../src/policy/constants"
import type { AutonomyPolicyView, ViolationView } from "../api/schemas"
import { levelBlockers, LEVEL_LABELS } from "../lib/policy-draft"
import { EnforcementLabel, type Enforcement } from "./enforcement-label"
import { LevelButtons } from "./level-buttons"
import { NotConnected } from "./states"
import { ViolationList } from "./violation-list"

export const CLASS_LABELS: Record<SignalClass, string> = {
  github_issue: "GitHub issue",
  ci_failure: "CI failure on main",
  manual: "Manual item",
  sentry: "Sentry error",
  posthog: "PostHog signal",
  readiness_setup: "Readiness setup",
}

const LIMITED_BY = {
  policy: "the policy",
  hard_ceiling: "a limit set in code",
  founder_decision: "a founder decision",
  readiness: "readiness",
} as const

export interface AutonomyTableProps {
  /** The draft: what the buttons show as pressed. */
  value: Record<SignalClass, Level>
  /** What is saved, which an effective level is compared with. */
  saved: Record<SignalClass, Level>
  onChange(cls: SignalClass, level: Level): void
  decisions: AutonomyPolicyView["decisions"]
  effective: AutonomyPolicyView["effective"]
  /** hq's word for `autonomy`: the levels are recorded until autonomous starts are decided and wired. */
  enforcement: Enforcement
  violations: readonly ViolationView[]
}

/**
 * The autonomy level of each signal class: the six classes of hq, readiness setup last, then
 * "Design comment" as not connected (Phase 6 builds it). Every button reads the draft and writes it
 * through `onChange`; what the founders have not decided is disabled with the reason.
 */
export function AutonomyTable({
  value,
  saved,
  onChange,
  decisions,
  effective,
  enforcement,
  violations,
}: AutonomyTableProps) {
  const own = (cls: SignalClass) => violations.filter((v) => v.path === `autonomy.${cls}`)
  const owned = new Set(SIGNAL_CLASSES.map((cls) => `autonomy.${cls}`))
  const leftover = violations.filter((v) => !owned.has(v.path))
  return (
    <>
      <ul className="m-0 flex list-none flex-col p-0">
        {SIGNAL_CLASSES.map((cls) => {
          const clamp = effective[cls]
          const clamped = clamp.limitedBy !== null && clamp.level !== saved[cls]
          return (
            <li
              key={cls}
              className="flex flex-col gap-2 border-t border-border py-2.5 text-[13px] sm:flex-row sm:items-start sm:gap-3"
            >
              <div className="flex min-w-0 flex-col gap-1 sm:flex-[0_0_40%]">
                <span className="min-w-0 font-medium text-foreground">{CLASS_LABELS[cls]}</span>
                {clamped && clamp.limitedBy ? (
                  <span className="text-xs text-soft">
                    {`Effective today: ${LEVEL_LABELS[clamp.level]}, limited by ${LIMITED_BY[clamp.limitedBy]}`}
                  </span>
                ) : null}
              </div>
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <LevelButtons
                  name={CLASS_LABELS[cls]}
                  value={value[cls]}
                  blockers={levelBlockers(cls, decisions)}
                  onChange={(level) => onChange(cls, level)}
                />
                <ViolationList violations={own(cls)} />
              </div>
            </li>
          )
        })}
        <li className="flex flex-col gap-2 border-t border-border py-2.5 text-[13px] sm:flex-row sm:items-start sm:gap-3">
          <span className="min-w-0 font-medium text-foreground sm:flex-[0_0_40%]">
            Design comment
          </span>
          <div className="min-w-0 flex-1">
            <NotConnected what="Level" source="Design review" />
          </div>
        </li>
      </ul>
      <ViolationList violations={leftover} />
      <p className="m-0 flex flex-wrap items-baseline gap-x-2 text-xs leading-normal text-soft">
        {decisions.autoDispatch ? (
          <EnforcementLabel value={enforcement} />
        ) : (
          "Recorded: applies when the founders decide autonomous starts. Today a founder starts every attempt; agents start work on their own only after the founders record that decision."
        )}
      </p>
    </>
  )
}
