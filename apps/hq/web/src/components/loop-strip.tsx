const STEPS = [
  {
    n: "01",
    name: "Measure",
    text: "The event log feeds every metric, so nothing is counted twice.",
  },
  {
    n: "02",
    name: "Propose",
    text: "A tuner agent reads trends and drafts one change with its evidence.",
  },
  {
    n: "03",
    name: "Test",
    text: "Replay past incidents first, then a live trial on one signal class.",
  },
  {
    n: "04",
    name: "Keep or revert",
    text: "Guardrails decide, not enthusiasm. A tripped guardrail reverts on its own.",
  },
] as const

/** The tuning loop in four steps: static copy from the design, no data. */
export function LoopStrip() {
  return (
    <ol className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2 xl:grid-cols-4">
      {STEPS.map((s) => (
        <li
          key={s.n}
          className="flex min-w-0 flex-col gap-1 rounded-card border border-border bg-muted p-3.5"
        >
          <span className="font-mono text-xs text-faint">{s.n}</span>
          <span className="text-sm font-semibold text-foreground">{s.name}</span>
          <span className="text-xs text-soft">{s.text}</span>
        </li>
      ))}
    </ol>
  )
}
