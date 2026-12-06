import type { ReactNode } from "react"

import type { SdlcView } from "../api/schemas"
import { MetricTile } from "./metric-tile"
import { Section } from "./section"

/** One group of the screen: its title and sub, then its tiles (and, for Outcome, the goals). */
export function MetricGroup({
  group,
  children,
}: {
  group: SdlcView["groups"][number]
  children?: ReactNode
}) {
  return (
    <Section id={`group-${group.id}`} title={group.title} description={group.sub}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {group.tiles.map((tile) => (
          <MetricTile key={tile.id} tile={tile} />
        ))}
      </div>
      {children}
    </Section>
  )
}
