import { KNOWN_SANDBOX_TOOLS } from "../../../src/policy/constants"
import type { ViolationView } from "../api/schemas"
import { EnforcementLabel, type Enforcement } from "./enforcement-label"
import { ViolationList } from "./violation-list"

/**
 * The tools an attempt's sandbox is recorded as allowing: the eight hq knows, as checkboxes. hq
 * stores the list and says whether anything acts on it (from `enforcement.sandboxTools`). A change
 * keeps the known order, so the same set is always the same list.
 */
export function SandboxTools({
  value,
  onChange,
  enforcement,
  violations,
}: {
  value: string[]
  onChange(next: string[]): void
  enforcement: Enforcement
  violations: readonly ViolationView[]
}) {
  const toggle = (tool: string, on: boolean) =>
    onChange(KNOWN_SANDBOX_TOOLS.filter((t) => (t === tool ? on : value.includes(t))))
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
        {KNOWN_SANDBOX_TOOLS.map((tool) => (
          <li key={tool} className="min-w-0">
            <label className="flex min-h-touch min-w-0 cursor-pointer items-center gap-2 rounded-control border border-border bg-muted px-3 font-mono text-xs wrap-anywhere text-foreground">
              <input
                type="checkbox"
                className="size-4 shrink-0 accent-primary"
                checked={value.includes(tool)}
                onChange={(event) => toggle(tool, event.target.checked)}
              />
              <span>{tool}</span>
            </label>
          </li>
        ))}
      </ul>
      <ViolationList violations={violations} />
      <EnforcementLabel value={enforcement} />
    </div>
  )
}
