import { Link } from "@tanstack/react-router"
import { useId } from "react"

import type { DesignDetail } from "../api/schemas"

const PRIMARY_LINK =
  "inline-flex min-h-touch max-w-full items-center justify-center rounded-lg border-2 border-solar bg-solar px-4 text-sm font-bold text-primary-foreground hover:bg-solar/85"

const comments = (n: number) => `${n} ${n === 1 ? "comment" : "comments"}`

/**
 * One design that waits for the founder, as the mock's "design review" card. The name is a
 * founder's or an agent's text and renders as a text node only. The one control is a link to the
 * design's newest version: the design page is where a version is accepted, never this card.
 */
export function DesignReviewCard({ design }: { design: DesignDetail }) {
  const titleId = useId()
  const version = design.newestVersion
  const addressed = design.comments.filter(
    (c) => c.state === "resolved" && c.resolvedInVersion === version,
  ).length
  const waiting = design.comments.filter((c) => c.state === "waiting_for_you").length
  return (
    <article
      aria-labelledby={titleId}
      className="flex min-w-0 flex-col gap-3 rounded-card border border-attention-border bg-attention-surface p-3.5"
    >
      <div className="flex min-w-0 flex-col gap-1 overflow-hidden">
        <span className="font-mono text-[11px] text-faint wrap-anywhere">
          {design.slug} · design review
        </span>
        <h3
          id={titleId}
          className="m-0 text-sm leading-snug font-medium text-foreground wrap-anywhere"
        >
          {design.name}
          {version === null ? "" : `, v${version} is ready`}
        </h3>
        <p className="m-0 text-xs leading-snug text-muted-foreground wrap-anywhere">
          {comments(addressed)} addressed, {waiting} waiting for you.
        </p>
      </div>
      <div>
        <Link
          to="/designs/$designSlug"
          params={{ designSlug: design.slug }}
          {...(version === null ? {} : { search: { v: version } })}
          className={PRIMARY_LINK}
          aria-describedby={titleId}
        >
          Open design
        </Link>
      </div>
    </article>
  )
}
