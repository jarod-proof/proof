import { Button } from "@proof/ui/components/ui/button"
import { Link } from "@tanstack/react-router"

import type { RepoReadinessView, SetupReply } from "../api/schemas"
import { setupKey, staticBrief } from "../lib/readiness-view"

type Setup = RepoReadinessView["setups"][number]

function ItemLink({ displayId }: { displayId: string }) {
  return (
    <Link
      to="/work/$itemId"
      params={{ itemId: displayId }}
      className="inline-flex min-h-touch items-center font-mono text-xs font-bold text-foreground underline"
    >
      {displayId}
    </Link>
  )
}

/**
 * What a setup request answered. Only `started` says anything started; a label-mode request made an
 * item and a brief and nothing else, and the page says so in the plan's words. The brief is shown
 * as hq's static part only (the founder's note hq appends after a line of dashes is not part of the
 * text that becomes an issue) and as text.
 */
function Reply({ reply }: { reply: SetupReply }) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p className="m-0 flex flex-wrap items-center gap-x-2 text-xs text-soft">
        <span>{reply.started ? "Started:" : "Requested:"}</span>
        <ItemLink displayId={reply.displayId} />
      </p>
      <pre className="m-0 max-w-full overflow-x-auto rounded-control border border-border bg-muted p-2.5 font-mono text-[11px] leading-normal whitespace-pre-wrap text-soft wrap-anywhere">
        {staticBrief(reply.brief)}
      </pre>
      {reply.started ? null : reply.dispatch === "label" ? (
        <p className="m-0 text-xs leading-normal text-solar">
          Nothing has started. Open a GitHub issue with this text and add the{" "}
          <code className="font-mono">agent:build</code> label to start it. The agent then works
          under the ordinary rules for a labelled issue; a pull request that touches a Tier 1 path
          still needs your merge.
        </p>
      ) : (
        <>
          <p className="m-0 text-xs leading-normal text-solar">Nothing has started.</p>
          {reply.message ? (
            <p className="m-0 text-xs leading-normal text-soft wrap-anywhere">{reply.message}</p>
          ) : null}
        </>
      )}
    </div>
  )
}

/**
 * The gaps a setup could close, each with `Request setup`. A request makes an item and a brief; it
 * starts nothing in the shipped dispatch mode, and the section says only what the brief asks of the
 * agent, never what the agent will or will not do. A gap with an open request has no button (hq
 * allows one open request per gap).
 */
export function SetupList({
  setups,
  briefs,
  pending,
  errors,
  onSetup,
}: {
  setups: Setup[]
  /** The replies this page received, by `setupKey`. */
  briefs: Record<string, SetupReply>
  pending: string | null
  errors: Record<string, string>
  onSetup(input: { checkId: string; journeyId: string | null }): void
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="m-0 text-sm text-muted-foreground">
        A request makes a brief for a pull request that would close a gap. You merge every pull
        request. The brief asks the agent to open a pull request only: not to merge it and not to
        push to the default branch.
      </p>
      {setups.length === 0 ? (
        <p className="m-0 text-sm text-faint">No gap a setup can close right now.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {setups.map((setup) => {
            const key = setupKey(setup.checkId, setup.journeyId)
            const reply = briefs[key]
            const error = errors[key]
            return (
              <li
                key={key}
                className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-card p-3.5"
              >
                <span className="text-sm font-semibold wrap-anywhere">{setup.title}</span>
                {reply ? (
                  <Reply reply={reply} />
                ) : setup.open ? (
                  <p className="m-0 flex flex-wrap items-center gap-x-2 text-xs text-soft">
                    <span>Requested:</span>
                    <ItemLink displayId={setup.open.displayId} />
                    <span>Open the item to see where it stands.</span>
                  </p>
                ) : (
                  <div>
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-touch border-input px-4"
                      disabled={pending !== null}
                      onClick={() =>
                        onSetup({ checkId: setup.checkId, journeyId: setup.journeyId })
                      }
                    >
                      Request setup
                    </Button>
                  </div>
                )}
                {error ? (
                  <p role="alert" className="m-0 text-xs text-destructive wrap-anywhere">
                    {error}
                  </p>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
