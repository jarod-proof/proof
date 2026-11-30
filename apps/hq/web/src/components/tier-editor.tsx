import { Button } from "@proof/ui/components/ui/button"
import { Input } from "@proof/ui/components/ui/input"
import { Label } from "@proof/ui/components/ui/label"
import { Textarea } from "@proof/ui/components/ui/textarea"
import { useId } from "react"

import type { PolicyConfigView, ViolationView } from "../api/schemas"
import { useLinkedLines } from "../lib/use-linked-lines"
import { ViolationList } from "./violation-list"

type Tiers = PolicyConfigView["tiers"]
type Journey = Tiers["tier2"]["journeys"][number]

const FIELD = "min-h-touch font-mono text-xs"

function PathsBox({
  label,
  value,
  onChange,
}: {
  label: string
  value: readonly string[]
  onChange(next: string[]): void
}) {
  const id = useId()
  const { text, onText } = useLinkedLines(value, onChange)
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </Label>
      <Textarea
        id={id}
        value={text}
        rows={3}
        spellCheck={false}
        className={FIELD}
        onChange={(event) => onText(event.target.value)}
      />
    </div>
  )
}

function ChecksBox({
  label,
  value,
  onChange,
}: {
  label: string
  value: string
  onChange(next: string): void
}) {
  const id = useId()
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </Label>
      <Textarea
        id={id}
        value={value}
        rows={2}
        className="min-h-touch text-xs"
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  )
}

function JourneyRow({
  index,
  journey,
  onChange,
  onRemove,
}: {
  index: number
  journey: Journey
  onChange(next: Journey): void
  onRemove(): void
}) {
  const id = useId()
  return (
    <fieldset className="m-0 flex min-w-0 flex-col gap-2 rounded-control border border-border bg-background p-2.5">
      <legend className="px-1 text-xs font-medium text-soft">Journey {index + 1}</legend>
      <div className="flex min-w-0 flex-col gap-1">
        <Label htmlFor={`${id}-id`} className="text-xs text-muted-foreground">
          Journey id
        </Label>
        <Input
          id={`${id}-id`}
          value={journey.id}
          className={FIELD}
          onChange={(event) => onChange({ ...journey, id: event.target.value })}
        />
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <Label htmlFor={`${id}-name`} className="text-xs text-muted-foreground">
          Journey name
        </Label>
        <Input
          id={`${id}-name`}
          value={journey.name}
          className="min-h-touch text-xs"
          onChange={(event) => onChange({ ...journey, name: event.target.value })}
        />
      </div>
      <PathsBox
        label="Journey paths (one per line)"
        value={journey.paths}
        onChange={(paths) => onChange({ ...journey, paths })}
      />
      <Button
        type="button"
        variant="outline"
        className="min-h-touch self-start px-4"
        onClick={onRemove}
        aria-label={`Remove journey ${index + 1}`}
      >
        Remove journey
      </Button>
    </fieldset>
  )
}

function TierCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-control border border-border bg-muted px-3.5 py-3">
      <h3 className="m-0 text-[13px] font-semibold text-foreground">{title}</h3>
      {children}
    </div>
  )
}

/**
 * The checks and gates of the three blast-radius tiers. Tier 1's built-in never-auto-merge paths are
 * hq's and read-only; a founder adds paths on top, never removes one. hq refuses a path of Tier 1 in
 * a lower tier and anything else it will not hold (shown beside the tier that owns the field).
 */
export function TierEditor({
  value,
  onChange,
  neverAutoMerge,
  violations,
}: {
  value: Tiers
  onChange(next: Tiers): void
  neverAutoMerge: readonly string[]
  violations: readonly ViolationView[]
}) {
  const under = (tier: string) =>
    violations.filter((v) => v.path === `tiers.${tier}` || v.path.startsWith(`tiers.${tier}.`))
  const owned = ["tier1", "tier2", "tier3"].flatMap(under)
  const leftover = violations.filter((v) => !owned.includes(v))
  const setJourneys = (journeys: Journey[]) =>
    onChange({ ...value, tier2: { ...value.tier2, journeys } })
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <TierCard title="Tier 1 · Irreversible">
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-xs text-muted-foreground">
            Built in: set in code, needs a founder decision record
          </span>
          <ul aria-label="Built-in Tier 1 paths" className="m-0 flex list-none flex-wrap gap-1 p-0">
            {neverAutoMerge.map((glob) => (
              <li
                key={glob}
                className="rounded-control border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] wrap-anywhere text-soft"
              >
                {glob}
              </li>
            ))}
          </ul>
        </div>
        <PathsBox
          label="Also gate these paths (one per line)"
          value={value.tier1.paths}
          onChange={(paths) => onChange({ ...value, tier1: { ...value.tier1, paths } })}
        />
        <ChecksBox
          label="Tier 1 checks"
          value={value.tier1.checks}
          onChange={(checks) => onChange({ ...value, tier1: { ...value.tier1, checks } })}
        />
        <ViolationList violations={under("tier1")} />
      </TierCard>
      <TierCard title="Tier 2 · Core journeys">
        <PathsBox
          label="Core journey paths (one per line)"
          value={value.tier2.paths}
          onChange={(paths) => onChange({ ...value, tier2: { ...value.tier2, paths } })}
        />
        <div className="flex min-w-0 flex-col gap-2">
          {value.tier2.journeys.map((journey, i) => (
            <JourneyRow
              key={i}
              index={i}
              journey={journey}
              onChange={(next) =>
                setJourneys(value.tier2.journeys.map((j, k) => (k === i ? next : j)))
              }
              onRemove={() => setJourneys(value.tier2.journeys.filter((_, k) => k !== i))}
            />
          ))}
          <Button
            type="button"
            variant="outline"
            className="min-h-touch self-start px-4"
            onClick={() => setJourneys([...value.tier2.journeys, { id: "", name: "", paths: [] }])}
          >
            Add journey
          </Button>
        </div>
        <ChecksBox
          label="Tier 2 checks"
          value={value.tier2.checks}
          onChange={(checks) => onChange({ ...value, tier2: { ...value.tier2, checks } })}
        />
        <ViolationList violations={under("tier2")} />
      </TierCard>
      <TierCard title="Tier 3 · Everything else">
        <ChecksBox
          label="Tier 3 checks"
          value={value.tier3.checks}
          onChange={(checks) => onChange({ ...value, tier3: { ...value.tier3, checks } })}
        />
        <ViolationList violations={under("tier3")} />
      </TierCard>
      <ViolationList violations={leftover} />
    </div>
  )
}
