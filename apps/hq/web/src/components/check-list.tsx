import type { SpecCheck } from "../../../src/intent/spec-body"
import { checkMethodLabel } from "../../../src/intent/labels"

/**
 * A spec's acceptance checks: the text and how it will be checked, in the founder's own words. A
 * check shows its method and never a result: nothing runs these checks in this phase, so there is
 * no pass or fail to show. Every text is untrusted and rendered as text.
 */
export function CheckList({ checks }: { checks: readonly SpecCheck[] }) {
  return (
    <ul aria-label="Acceptance checks" className="m-0 flex list-none flex-col gap-2 p-0">
      {checks.map((check) => (
        <li
          key={check.key}
          className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-control border border-border bg-card px-3 py-2.5 text-sm"
        >
          <span className="min-w-0 flex-[1_1_240px] leading-snug wrap-anywhere">{check.text}</span>
          <span className="font-mono text-[11px] text-faint wrap-anywhere">
            {checkMethodLabel(check.method, check.detail)}
          </span>
        </li>
      ))}
    </ul>
  )
}
