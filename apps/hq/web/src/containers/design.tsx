import { useQuery } from "@tanstack/react-query"
import { Link, Navigate, useNavigate } from "@tanstack/react-router"
import { useState } from "react"

import { HqError } from "../api/errors"
import { hqKeys } from "../api/query-keys"
import type { DesignDetail, DesignVersion, DesignVersionDetail } from "../api/schemas"
import { COMMENT_KEY, replyKey, resolveKey } from "../components/comments-panel"
import { RequestDesignForm, type RequestDesignInput } from "../components/design-file-nav"
import { DESIGN_RENDER_DECISION, renderModeFor } from "../components/design-preview"
import { EmptyState, ErrorBlock, errorMessage, LoadingBlock } from "../components/states"
import { PageHeader } from "../components/page-header"
import { useHq } from "../lib/use-hq"
import { useOneWrite } from "../lib/use-one-write"
import { type DesignActions, DesignPage } from "../pages/design-page"

const CONTENT_TYPES = { html: "text/html", svg: "image/svg+xml", md: "text/markdown" } as const
const BACK_LINK =
  "inline-flex min-h-touch items-center self-start rounded-control border-2 border-input px-4 text-sm font-bold text-foreground hover:bg-accent"

/** hq's own words for a stale head; the screen adds what to do about it. */
const CHANGED = "The version changed since you looked"
const friendly = (message: string | undefined): string | null =>
  message === undefined ? null : message === CHANGED ? `${CHANGED}. Look again.` : message

const asHqError = (error: unknown): HqError =>
  error instanceof HqError
    ? error
    : new HqError({ kind: "server", status: 0, message: "unexpected" })

/** A version with no stored file, as a comparison needs it: only its number and branch matter. */
function withoutFile(design: DesignDetail, version: DesignVersion): DesignVersionDetail {
  return { ...version, contentType: CONTENT_TYPES[design.extension], content: null }
}

/** What each screen of this file reads for its Request design form: the specs to link. */
function useSpecOptions() {
  const { client } = useHq()
  const goals = useQuery({ queryKey: hqKeys.goals(), queryFn: () => client.listGoals() })
  const seen = new Set<string>()
  return (goals.data?.goals ?? [])
    .flatMap((goal) => goal.specs)
    .filter((spec) => !seen.has(spec.slug) && seen.add(spec.slug))
    .map((spec) => ({ slug: spec.slug, title: spec.title }))
}

/** Founder writes of the Designs screens: one at a time, once per click, never retried. */
function useDesignWrites() {
  const { queryClient } = useHq()
  const { pending, errors, write } = useOneWrite({
    queryClient,
    invalidate: [hqKeys.designsAll(), hqKeys.factoryStatus()],
  })
  const [lastRan, setLastRan] = useState<string | null>(null)
  const run = async (key: string, send: () => Promise<string>): Promise<boolean> => {
    const ran = await write(key, send)
    if (ran) setLastRan(key)
    return ran
  }
  const error = pending === null && lastRan !== null ? friendly(errors[lastRan]) : null
  return { pending, error, errors, run }
}

function NotFound() {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <EmptyState
        title="Design not found"
        description="There is no such design. The address may be mistyped, or the design is not in this organization."
      />
      <Link to="/designs" className={BACK_LINK}>
        Back to Designs
      </Link>
    </div>
  )
}

/**
 * `/designs`: replaces itself with the first design that is in review, else the first listed. With
 * no design it says so, and the founder can request one (the repository comes from the board).
 */
export function Designs() {
  const { client } = useHq()
  const navigate = useNavigate()
  const list = useQuery({ queryKey: hqKeys.designs(), queryFn: () => client.listDesigns() })
  const board = useQuery({ queryKey: hqKeys.workBoard(), queryFn: () => client.getWorkBoard() })
  const specOptions = useSpecOptions()
  const writes = useDesignWrites()

  if (list.data === undefined) {
    return list.isError ? (
      <ErrorBlock error={asHqError(list.error)} onRetry={() => void list.refetch()} />
    ) : (
      <LoadingBlock label="the designs" />
    )
  }
  const first =
    list.data.designs.find((d) => d.status.state === "in_review") ?? list.data.designs[0]
  if (first) {
    return <Navigate to="/designs/$designSlug" params={{ designSlug: first.slug }} replace />
  }
  const repo = board.data?.repos[0] ?? null
  const reason =
    board.data !== undefined && repo === null
      ? "No repository is set up yet."
      : board.isError
        ? "Could not read the repositories. Reload to try again."
        : null
  const request = (input: RequestDesignInput) => {
    if (repo === null) return
    void writes
      .run("request", async () => {
        await client.requestDesign({ ...input, repo })
        return ""
      })
      .then((ran) => {
        if (ran) void navigate({ to: "/designs/$designSlug", params: { designSlug: input.slug } })
      })
  }
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageHeader title="Designs" />
      <EmptyState
        title="No designs yet"
        description="Ask the design agent for one. It drafts each version on a branch and opens a pull request."
      />
      {writes.error ? (
        <p role="alert" className="m-0 text-sm text-destructive wrap-anywhere">
          {writes.error}
        </p>
      ) : null}
      <div className="max-w-sm">
        <RequestDesignForm
          specOptions={specOptions}
          pending={writes.pending === "request"}
          disabledReason={reason}
          onRequestDesign={request}
        />
      </div>
    </div>
  )
}

/**
 * The Design workspace for one design. It reads the design, the list of files, the selected
 * version's file (only when hq stored one) and how requests are picked up. Every write is sent from
 * a click only, once, never retried, one at a time, and the screen reads again before the next.
 */
export function Design({ designSlug, version: wanted }: { designSlug: string; version?: number }) {
  const { client } = useHq()
  const navigate = useNavigate()
  const list = useQuery({ queryKey: hqKeys.designs(), queryFn: () => client.listDesigns() })
  const detail = useQuery({
    queryKey: hqKeys.design(designSlug),
    queryFn: () => client.getDesign(designSlug),
  })
  const status = useQuery({
    queryKey: hqKeys.factoryStatus(),
    queryFn: () => client.getFactoryStatus(),
  })
  const session = useQuery({ queryKey: hqKeys.session(), queryFn: () => client.session() })
  const specOptions = useSpecOptions()
  const writes = useDesignWrites()
  // The comparison asked for: from `from` to `to` (a version change forgets it).
  const [asked, setAsked] = useState<{ from: number; to: number } | null>(null)

  const design = detail.data
  const versions = design?.versions ?? []
  const newest = design?.newestVersion ?? 0
  const selected =
    wanted !== undefined && versions.some((v) => v.number === wanted) ? wanted : newest
  const meta = versions.find((v) => v.number === selected) ?? null
  const fetchFile = (n: number, enabled: boolean) => ({
    queryKey: hqKeys.designVersion(designSlug, n),
    queryFn: () => client.getDesignVersion(designSlug, n),
    enabled,
  })
  const file = useQuery(fetchFile(selected, meta?.hasContent === true))
  const comparing = asked !== null && asked.to === selected ? asked.from : null
  const fromMeta = versions.find((v) => v.number === comparing) ?? null
  const fromFile = useQuery(
    fetchFile(comparing ?? 0, comparing !== null && fromMeta?.hasContent === true),
  )
  const toFile = useQuery(
    fetchFile(selected, comparing !== null && meta?.hasContent === true && selected === asked?.to),
  )

  if (design === undefined || list.data === undefined) {
    const failed = detail.isError ? detail : list.isError ? list : null
    if (failed) {
      const error = asHqError(failed.error)
      // A slug hq cannot read (400) is as good as one it does not have (404).
      if (detail.isError && (error.kind === "not-found" || error.kind === "bad-request")) {
        return <NotFound />
      }
      return (
        <ErrorBlock
          error={error}
          onRetry={() => {
            void detail.refetch()
            void list.refetch()
          }}
        />
      )
    }
    return <LoadingBlock label="the design" />
  }

  const mode = renderModeFor(design.extension, meta?.hasContent === true, DESIGN_RENDER_DECISION)
  const compare =
    comparing !== null && fromMeta !== null && meta !== null
      ? (() => {
          const from = fromMeta.hasContent ? fromFile.data : withoutFile(design, fromMeta)
          const to = meta.hasContent ? toFile.data : withoutFile(design, meta)
          return from && to ? { from, to } : null
        })()
      : null
  const compareFailed = comparing !== null && (fromFile.isError || toFile.isError)

  const actions: DesignActions = {
    pending: writes.pending,
    error: writes.error ?? (compareFailed ? "The files could not be read to compare them." : null),
    onSelectVersion: (n) =>
      void navigate({
        to: "/designs/$designSlug",
        params: { designSlug },
        search: { v: n },
        replace: true,
      }),
    onCompare: (from) => setAsked(from === null ? null : { from, to: selected }),
    onComment: ({ body, anchor, replyToCommentId }) => {
      if (replyToCommentId !== undefined) {
        // A founder's reply: the same operation as a comment, naming the thread. No anchor, no version.
        void writes.run(replyKey(replyToCommentId), async () => {
          await client.commentOnDesign({ designId: design.id, body, replyToCommentId })
          return ""
        })
        return
      }
      void writes.run(COMMENT_KEY, async () => {
        await client.commentOnDesign({
          designId: design.id,
          body,
          ...(anchor ? { anchor } : {}),
          versionNumber: selected,
        })
        return ""
      })
    },
    onResolve: (commentId, resolved) =>
      void writes.run(resolveKey(commentId), async () => {
        await client.resolveDesignComment({ commentId, resolved })
        return ""
      }),
    onAccept: ({ versionNumber, headSha }) =>
      void writes.run("accept", async () => {
        await client.acceptDesignVersion({ designId: design.id, versionNumber, headSha })
        return ""
      }),
    onRequestDesign: (input) => {
      void writes
        .run("request", async () => {
          await client.requestDesign({ ...input, repo: design.repo })
          return ""
        })
        .then((ran) => {
          if (ran) void navigate({ to: "/designs/$designSlug", params: { designSlug: input.slug } })
        })
    },
  }

  return (
    <DesignPage
      designs={list.data.designs}
      design={design}
      version={meta?.hasContent ? (file.data ?? null) : null}
      compare={compare}
      comparing={comparing}
      mode={mode}
      selectedVersion={selected}
      actions={actions}
      pickup={status.data?.intent?.pickup ?? "ask"}
      founder={session.data ? { id: session.data.id, name: session.data.name } : null}
      versionError={file.isError ? errorMessage(file.error) : null}
      onRetryVersion={() => void file.refetch()}
      specOptions={specOptions}
    />
  )
}
