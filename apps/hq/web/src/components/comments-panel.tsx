import { Button } from "@proof/ui/components/ui/button"
import { Input } from "@proof/ui/components/ui/input"
import { Textarea } from "@proof/ui/components/ui/textarea"
import { useEffect, useId, useRef, useState } from "react"

import { COMMENT_BODY_MAX } from "../../../src/operations/design-schemas"
import type { CommentView } from "../api/schemas"
import type { RenderMode } from "./design-preview"

/** The keys of a write in the one-write lock: the panel reads which of its own is on its way. */
export const COMMENT_KEY = "comment"
export const replyKey = (commentId: string) => `reply:${commentId}`
export const resolveKey = (commentId: string) => `resolve:${commentId}`

export interface CommentInput {
  body: string
  anchor?: { x: number; y: number }
  replyToCommentId?: string
}

const STATUS_TONE = {
  resolved: "text-success",
  waiting_for_you: "text-solar",
  open: "text-muted-foreground",
} as const

function statusText(comment: CommentView): string {
  if (comment.state === "resolved") {
    return comment.resolvedInVersion === null
      ? "Resolved"
      : `Resolved in v${comment.resolvedInVersion}`
  }
  return comment.state === "waiting_for_you" ? "Waiting for you" : "Open"
}

/**
 * Clears a field once its own write has ended and what it was for is now in the list (`count` grew
 * between the write starting and ending). A refused write leaves the text where it was.
 */
function useClearAfterWrite(
  mine: string,
  pending: string | null,
  count: number,
  clear: () => void,
) {
  const started = useRef<number | null>(null)
  useEffect(() => {
    if (pending === mine && started.current === null) started.current = count
    else if (pending !== mine && started.current !== null) {
      if (count > started.current) clear()
      started.current = null
    }
  }, [pending, count, mine, clear])
}

function ReplyBox({
  comment,
  pending,
  onComment,
}: {
  comment: CommentView
  pending: string | null
  onComment(input: CommentInput): void
}) {
  const id = useId()
  const [text, setText] = useState("")
  const key = replyKey(comment.id)
  useClearAfterWrite(key, pending, comment.replies.length, () => setText(""))
  const body = text.trim()
  return (
    <form
      className="ml-8 flex min-w-0 flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        if (body === "" || pending !== null) return
        onComment({ body, replyToCommentId: comment.id })
      }}
    >
      <Textarea
        id={id}
        aria-label={`Reply to comment ${comment.number}`}
        placeholder="Answer the agent"
        className="min-h-touch"
        maxLength={COMMENT_BODY_MAX}
        value={text}
        disabled={pending !== null}
        onChange={(event) => setText(event.target.value)}
      />
      <div>
        <Button
          type="submit"
          variant="outline"
          className="min-h-touch border-input px-4"
          disabled={body === "" || pending !== null}
        >
          Send reply
        </Button>
      </div>
    </form>
  )
}

/** One comment with its replies, its status and its Resolve or Reopen button. */
export function CommentThread({
  comment,
  mode,
  active,
  pending,
  onComment,
  onResolve,
}: {
  comment: CommentView
  mode: RenderMode
  active: boolean
  pending: string | null
  onComment(input: CommentInput): void
  onResolve(commentId: string, resolved: boolean): void
}) {
  const resolved = comment.state === "resolved"
  return (
    <li
      aria-label={`Comment ${comment.number}`}
      aria-current={active ? "true" : undefined}
      className={`flex min-w-0 flex-col gap-2 rounded-card border bg-card px-3.5 py-3 ${
        active ? "border-primary" : "border-border"
      }`}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <span
          data-testid="comment-pin"
          className={`flex size-[22px] shrink-0 items-center justify-center rounded-full font-mono text-[11px] font-semibold text-primary-foreground ${
            resolved ? "bg-success" : "bg-solar"
          }`}
        >
          {comment.number}
        </span>
        <p
          data-testid="comment-body"
          className="m-0 min-w-0 text-[13px] leading-snug whitespace-pre-wrap text-foreground wrap-anywhere"
        >
          {comment.body}
        </p>
      </div>
      {mode !== "image" && comment.anchor ? (
        <span className="ml-8 font-mono text-[11px] text-faint">
          {`Pinned at ${comment.anchor.x}%, ${comment.anchor.y}%`}
        </span>
      ) : null}
      {comment.replies.map((reply) => (
        <div
          key={reply.id}
          className="ml-8 flex min-w-0 flex-col gap-1 rounded-control bg-panel px-2.5 py-2"
        >
          <span className="font-mono text-[10.5px] text-primary">
            {reply.author === "agent" ? "agent" : "you"}
          </span>
          <p
            data-testid="reply-body"
            className="m-0 min-w-0 text-[12.5px] leading-snug whitespace-pre-wrap text-soft wrap-anywhere"
          >
            {reply.body}
          </p>
        </div>
      ))}
      <div className="ml-8 flex flex-wrap items-center gap-2">
        <span
          data-testid="comment-status"
          className={`text-[11px] font-medium ${STATUS_TONE[comment.state]}`}
        >
          {statusText(comment)}
        </span>
        <Button
          type="button"
          variant="outline"
          className="min-h-touch border-input px-3 text-xs"
          aria-label={`${resolved ? "Reopen" : "Resolve"} comment ${comment.number}`}
          disabled={pending !== null}
          onClick={() => onResolve(comment.id, !resolved)}
        >
          {resolved ? "Reopen" : "Resolve"}
        </Button>
      </div>
      {comment.state === "waiting_for_you" ? (
        <ReplyBox comment={comment} pending={pending} onComment={onComment} />
      ) : null}
    </li>
  )
}

/**
 * The comment threads of a design and the form that adds to them. Every body is text. A founder's
 * reply is a comment with `replyToCommentId` (the agent's own reply is another operation this app
 * never calls). A pin placed on the preview (`draft`) travels with the next comment; without one the
 * comment has no anchor.
 */
export function CommentsPanel({
  comments,
  counts,
  mode,
  canComment,
  draft,
  active,
  pending,
  onClearPin,
  onComment,
  onResolve,
}: {
  comments: CommentView[]
  counts: { open: number; resolved: number }
  mode: RenderMode
  canComment: boolean
  draft: { x: number; y: number } | null
  active: number | null
  pending: string | null
  onClearPin(): void
  onComment(input: CommentInput): void
  onResolve(commentId: string, resolved: boolean): void
}) {
  const [text, setText] = useState("")
  const body = text.trim()
  useClearAfterWrite(COMMENT_KEY, pending, comments.length, () => {
    setText("")
    onClearPin()
  })
  return (
    <aside aria-label="Comments" className="flex min-w-0 flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="m-0 text-[13px] font-semibold text-foreground">Comments</h2>
        <span className="font-mono text-[11px] text-muted-foreground">
          {`${counts.resolved} resolved · ${counts.open} open`}
        </span>
      </div>
      {comments.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">No comments yet.</p>
      ) : (
        <ol className="m-0 flex list-none flex-col gap-2.5 p-0">
          {comments.map((comment) => (
            <CommentThread
              key={comment.id}
              comment={comment}
              mode={mode}
              active={active === comment.number}
              pending={pending}
              onComment={onComment}
              onResolve={onResolve}
            />
          ))}
        </ol>
      )}
      <form
        className="mt-auto flex min-w-0 flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          if (body === "" || !canComment || pending !== null) return
          onComment(draft ? { body, anchor: draft } : { body })
        }}
      >
        {draft ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs text-soft">{`Pin placed at ${draft.x}%, ${draft.y}%`}</span>
            <Button
              type="button"
              variant="outline"
              className="min-h-touch border-input px-3 text-xs"
              disabled={pending !== null}
              onClick={onClearPin}
            >
              Remove pin
            </Button>
          </div>
        ) : null}
        <div className="flex gap-2">
          <Input
            aria-label="Comment or ask the design agent"
            placeholder="Comment or ask the design agent"
            className="min-h-touch flex-1"
            maxLength={COMMENT_BODY_MAX}
            value={text}
            disabled={!canComment || pending !== null}
            onChange={(event) => setText(event.target.value)}
          />
          <Button
            type="submit"
            className="min-h-touch px-4"
            disabled={body === "" || !canComment || pending !== null}
          >
            Send
          </Button>
        </div>
        {canComment ? null : (
          <p className="m-0 text-xs text-faint">Comments open when the agent records v1.</p>
        )}
      </form>
    </aside>
  )
}
