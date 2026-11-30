export type Enforcement = "enforced" | "recorded"

/** The words for hq's own `enforcement` answer; nothing here is a constant of the page. */
export function enforcementText(value: Enforcement): string {
  return value === "enforced" ? "Enforced" : "Recorded, not enforced"
}

/**
 * Whether hq acts on a setting or only stores it. `value` is what `get_autonomy_policy.enforcement`
 * says for that setting; `detail` is one more clause in the same line ("no push relay yet").
 */
export function EnforcementLabel({ value, detail }: { value: Enforcement; detail?: string }) {
  const text = enforcementText(value)
  return (
    <span
      data-enforcement={value}
      className={`text-xs ${value === "enforced" ? "text-success" : "text-muted-foreground"}`}
    >
      {detail ? `${text}: ${detail}` : text}
    </span>
  )
}
