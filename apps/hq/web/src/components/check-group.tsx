import type { RepoReadinessView } from "../api/schemas"
import { attestKey } from "../lib/readiness-view"
import { Section } from "./section"
import { CheckRow } from "./check-row"

type Group = RepoReadinessView["groups"][number]

/** One of the four groups (reproduce, detect, verify, undo): its question, its why, its checks. */
export function CheckGroup({
  group,
  now,
  pending,
  errors,
  onAttest,
}: {
  group: Group
  now: string
  pending: string | null
  errors: Record<string, string>
  onAttest(checkId: string, note: string): void
}) {
  return (
    <Section id={`group-${group.id}`} title={group.name} description={group.why}>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {group.checks.map((check) => (
          <CheckRow
            key={check.id}
            check={check}
            now={now}
            busy={pending !== null}
            error={errors[attestKey(check.id)] ?? null}
            onAttest={(note) => onAttest(check.id, note)}
          />
        ))}
      </ul>
    </Section>
  )
}
