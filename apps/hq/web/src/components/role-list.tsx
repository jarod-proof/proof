import type { SdlcView } from "../api/schemas"

const ROLES = {
  triager: { name: "Triager", unit: "investigations" },
  fixer: { name: "Fixer", unit: "fix attempts" },
  reviewer: { name: "Reviewer", unit: "reviews" },
  verifier: { name: "Verifier", unit: "windows closed" },
} as const

/** What each agent role did in the range, counted from the work items' own records. */
export function RoleList({ roles }: { roles: SdlcView["roles"] }) {
  return (
    <ul className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2">
      {roles.map((r) => (
        <li
          key={r.role}
          className="flex min-w-0 flex-col gap-1 rounded-card border border-border bg-muted p-3.5"
        >
          <span className="text-sm font-medium text-foreground">{ROLES[r.role].name}</span>
          <span className="font-mono text-xs text-soft">
            {r.count} {ROLES[r.role].unit}
          </span>
          <span className="text-xs text-faint">
            {r.detail.map((d) => `${d.label}: ${d.count}`).join(" · ")}
          </span>
        </li>
      ))}
    </ul>
  )
}
