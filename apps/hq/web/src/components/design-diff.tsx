import { diffLines } from "../../../src/design/diff"
import type { DesignVersionDetail } from "../api/schemas"
import { githubCompareUrl, LINK_BUTTON } from "./design-preview"

const MARK = { same: " ", add: "+", del: "-" } as const
const WORD = { same: "", add: "added ", del: "removed " } as const
const TONE = {
  same: "text-muted-foreground",
  add: "bg-ok-surface text-success",
  del: "bg-attention-surface text-destructive",
} as const

/**
 * Two versions of a design file as a plain line diff: added and removed lines as text (never as
 * markup). When either file is not stored here (a version recorded with no snapshot) the diff is a
 * link to GitHub's compare view, built from the repo and the two branches.
 */
export function DesignDiff({
  from,
  to,
  repo,
}: {
  from: DesignVersionDetail
  to: DesignVersionDetail
  repo: string
}) {
  const title = `v${from.number} to v${to.number}`
  const lines =
    from.content !== null && to.content !== null ? diffLines(from.content, to.content) : null
  const compareUrl = githubCompareUrl(repo, from.branch, to.branch)
  return (
    <section
      aria-label={`Comparison ${title}`}
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-muted p-4"
    >
      <h2 className="m-0 text-sm font-semibold text-foreground">{title}</h2>
      {lines === null ? (
        <div className="flex flex-col items-start gap-2">
          <p className="m-0 text-sm text-soft">
            The files are not stored here, so there is no comparison to show.
          </p>
          {compareUrl ? (
            <a href={compareUrl} target="_blank" rel="noopener noreferrer" className={LINK_BUTTON}>
              {`Compare v${from.number} and v${to.number} on GitHub`}
            </a>
          ) : null}
        </div>
      ) : lines.every((line) => line.kind === "same") ? (
        <p className="m-0 text-sm text-soft">{`v${from.number} and v${to.number} are the same file.`}</p>
      ) : (
        <ol className="m-0 max-h-[32rem] list-none overflow-auto rounded-control border border-border bg-background p-0 font-mono text-xs">
          {lines.map((line, index) => (
            <li
              key={index}
              data-kind={line.kind}
              className={`flex gap-2 px-3 py-0.5 ${TONE[line.kind]}`}
            >
              <span aria-hidden="true" className="select-none">
                {MARK[line.kind]}
              </span>
              <span className="sr-only">{WORD[line.kind]}</span>
              <span data-line="" className="min-w-0 whitespace-pre-wrap wrap-anywhere">
                {line.text}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
