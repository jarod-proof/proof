/** The versions of a design as a group of toggle buttons: `v1 v2 v3`, the selected one pressed. */
export function VersionSwitch({
  versions,
  selected,
  onSelect,
}: {
  versions: number[]
  selected: number
  onSelect(version: number): void
}) {
  return (
    <fieldset className="m-0 flex min-w-0 gap-1 rounded-control border border-border bg-muted p-1">
      <legend className="sr-only">Versions</legend>
      {versions.map((n) => (
        <button
          key={n}
          type="button"
          aria-pressed={n === selected}
          className={`min-h-touch min-w-touch cursor-pointer rounded-md border-0 px-3 font-mono text-xs ${
            n === selected
              ? "bg-accent text-foreground"
              : "bg-transparent text-muted-foreground hover:bg-accent"
          }`}
          onClick={() => {
            if (n !== selected) onSelect(n)
          }}
        >
          {`v${n}`}
        </button>
      ))}
    </fieldset>
  )
}
