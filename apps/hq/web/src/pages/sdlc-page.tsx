import type { SdlcRange } from "../../../src/metrics/constants"
import type { SdlcView } from "../api/schemas"
import { GoalTiles } from "../components/goal-tiles"
import { MetricGroup } from "../components/metric-group"
import { PageHeader } from "../components/page-header"
import { RangePicker } from "../components/range-picker"
import { ResolvedChart, chartTitle } from "../components/resolved-chart"
import { RoleList } from "../components/role-list"
import { Section } from "../components/section"
import { SourceTable } from "../components/source-table"
import { StageBars } from "../components/stage-bars"

const SUBTITLE: Record<SdlcRange, string> = {
  "24h": "Last 24 hours",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
}

/** The header alone (also shown while the screen loads or fails, so the range can still be chosen). */
export function SdlcHeader({
  range,
  onRange,
}: {
  range: SdlcRange
  onRange(range: SdlcRange): void
}) {
  return (
    <PageHeader
      title="SDLC"
      subtitle={SUBTITLE[range]}
      actions={<RangePicker range={range} onRange={onRange} />}
    />
  )
}

export interface SdlcPageProps {
  view: SdlcView
  range: SdlcRange
  onRange(range: SdlcRange): void
}

/**
 * The SDLC screen: the four metric groups, the time per stage, items resolved per bucket, the
 * signal sources and the agent roles. Everything is hq's; the page computes nothing.
 */
export function SdlcPage({ view, range, onRange }: SdlcPageProps) {
  const signalToMerged = view.groups.flatMap((g) => g.tiles).find((t) => t.id === "signalToMerged")
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <SdlcHeader range={range} onRange={onRange} />
      {view.groups.map((group) => (
        <MetricGroup key={group.id} group={group}>
          {group.id === "outcome" ? <GoalTiles goals={view.goals} /> : null}
        </MetricGroup>
      ))}
      <a
        href="/app/tuning"
        className="inline-flex min-h-touch w-fit items-center text-sm text-primary hover:underline"
      >
        See how these feed tuning
      </a>
      <Section id="stages" title="Where the time goes">
        {signalToMerged ? <StageBars stages={view.stages} signalToMerged={signalToMerged} /> : null}
      </Section>
      <Section id="resolved" title={chartTitle(view.range)}>
        <ResolvedChart range={view.range} series={view.series} />
      </Section>
      <Section id="sources" title="By signal source">
        <SourceTable sources={view.sources} />
      </Section>
      <Section id="roles" title="Agent roles">
        <RoleList roles={view.roles} />
      </Section>
    </div>
  )
}
