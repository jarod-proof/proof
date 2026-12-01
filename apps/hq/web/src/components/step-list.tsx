import { Link } from "@tanstack/react-router"

import type { SpecDetail } from "../api/schemas"

/**
 * A spec's proposed breakdown: numbered steps with the owner role, and, once a step has become a
 * work item, a link to it (by display id). Step text is untrusted and rendered as text.
 */
export function StepList({ steps }: { steps: SpecDetail["steps"] }) {
  return (
    <ol aria-label="Proposed breakdown" className="m-0 flex list-none flex-col gap-2 p-0">
      {steps.map((step, index) => (
        <li
          key={step.key}
          className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-control border border-border px-3 py-2.5 text-sm"
        >
          <span className="w-5 shrink-0 font-mono text-[11px] text-primary">{index + 1}</span>
          <span className="min-w-0 flex-[1_1_220px] leading-snug wrap-anywhere">{step.text}</span>
          <span className="font-mono text-[11px] text-soft wrap-anywhere">
            {step.detail ? `${step.role} · ${step.detail}` : step.role}
          </span>
          {step.item ? (
            <Link
              to="/work/$itemId"
              params={{ itemId: step.item.displayId }}
              className="inline-flex min-h-touch items-center font-mono text-[11px] text-primary hover:underline"
            >
              {step.item.displayId}
            </Link>
          ) : null}
        </li>
      ))}
    </ol>
  )
}
