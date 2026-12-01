import { Button } from "@proof/ui/components/ui/button"
import { useEffect, useId, useState } from "react"

import type {
  DesignDetail,
  DesignSummary,
  DesignVersion,
  DesignVersionDetail,
} from "../api/schemas"
import { CommentsPanel } from "../components/comments-panel"
import { ConfirmInline } from "../components/confirm-inline"
import { DesignDiff } from "../components/design-diff"
import { DesignFileNav, type RequestDesignInput } from "../components/design-file-nav"
import {
  DesignPreview,
  githubFileUrl,
  githubPullUrl,
  LINK_BUTTON,
  PreviewFrame,
  type RenderMode,
} from "../components/design-preview"
import { PageHeader } from "../components/page-header"
import type { PinItem } from "../components/pin-layer"
import { LoadingBlock } from "../components/states"
import { VersionSwitch } from "../components/version-switch"

/** What the page can write. `pending` is the key of the write on its way (one at a time). */
export interface DesignActions {
  onSelectVersion(n: number): void
  /** The version to compare the selected one with, or null to close the comparison. */
  onCompare(from: number | null): void
  onComment(input: {
    body: string
    anchor?: { x: number; y: number }
    replyToCommentId?: string
  }): void
  onResolve(commentId: string, resolved: boolean): void
  onAccept(input: { versionNumber: number; headSha: string }): void
  onRequestDesign(input: RequestDesignInput): void
  pending: string | null
  error: string | null
}

export interface DesignPageProps {
  designs: DesignSummary[]
  design: DesignDetail
  /** The selected version with its file; null while it is read, or when none is stored. */
  version: DesignVersionDetail | null
  compare: { from: DesignVersionDetail; to: DesignVersionDetail } | null
  mode: RenderMode
  selectedVersion: number
  actions: DesignActions
  /** How a request is picked up: `ask` means nobody starts the agent but the founder. */
  pickup: "dispatch" | "ask"
  /** The version a comparison was asked for, while its two files are read. */
  comparing?: number | null
  /** The founder looking at the page: names their own acceptance. */
  founder?: { id: string; name: string } | null
  /** Why the selected version's file could not be read. */
  versionError?: string | null
  onRetryVersion?: () => void
  specOptions?: { slug: string; title: string }[]
  /** Why a design cannot be requested (no repository known). */
  requestDisabledReason?: string | null
}

const sha7 = (sha: string) => sha.slice(0, 7)

/**
 * The comments whose pins belong on `selected`: a comment is on the versions from the one it was
 * made on until the one that resolved it. (The mock shows all five pins on v3, four of them
 * resolved in v3.)
 */
function pinsFor(design: DesignDetail, selected: number): PinItem[] {
  return design.comments.flatMap((c) =>
    c.anchor !== null &&
    c.versionNumber <= selected &&
    (c.resolvedInVersion === null || c.resolvedInVersion >= selected)
      ? [{ number: c.number, state: c.state, x: c.anchor.x, y: c.anchor.y }]
      : [],
  )
}

function PullRequestLink({ design, version }: { design: DesignDetail; version: DesignVersion }) {
  const url = version.pullRequest ? githubPullUrl(design.repo, version.pullRequest.number) : null
  return url && version.pullRequest ? (
    <a href={url} target="_blank" rel="noopener noreferrer" className={LINK_BUTTON}>
      {`Pull request #${version.pullRequest.number}`}
    </a>
  ) : null
}

const NOTE = "m-0 max-w-full text-xs text-soft wrap-anywhere"

/** What can be done about accepting `version`: the button, or the reason it is not offered. */
function AcceptArea({
  design,
  version,
  founder,
  pending,
  onAccept,
}: {
  design: DesignDetail
  version: DesignVersion
  founder: DesignPageProps["founder"]
  pending: boolean
  onAccept: DesignActions["onAccept"]
}) {
  const reasonId = useId()
  const pr = version.pullRequest
  const label = `Accept v${version.number}`

  if (version.accepted) {
    const by = founder && founder.id === version.accepted.by ? founder.name : "a founder"
    const merged = pr?.mergedAt != null
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p className={NOTE}>
          {`Accepted by ${by} for ${sha7(version.accepted.headSha)}${merged ? "" : "; merge it on GitHub"}`}
        </p>
        {merged ? <span className="text-xs font-medium text-success">Merged</span> : null}
        <PullRequestLink design={design} version={version} />
      </div>
    )
  }
  if (pr?.state === "merged") {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p className={NOTE}>
          The pull request was merged on GitHub at a head you never accepted. It was merged without
          your acceptance.
        </p>
        <PullRequestLink design={design} version={version} />
      </div>
    )
  }
  const other = design.versions.find(
    (v) => v.number !== version.number && v.accepted && v.pullRequest?.mergedAt == null,
  )
  const reason = version.moved
    ? "The pull request moved since this version was recorded; ask the agent to record it again"
    : !pr || pr.state !== "open"
      ? "No open pull request is recorded for this version."
      : other
        ? `Merge or close the pull request of v${other.number} first.`
        : null
  if (reason !== null) {
    return (
      <div className="flex min-w-0 flex-col items-start gap-1">
        <Button type="button" className="min-h-touch px-4" disabled aria-describedby={reasonId}>
          {label}
        </Button>
        <p id={reasonId} className={NOTE}>
          {reason}
        </p>
      </div>
    )
  }
  const head = sha7(version.headSha)
  return (
    // The mock's Accept is the primary action: the trigger takes the primary colours here.
    <div className="flex min-w-0 max-w-md flex-col [&>button]:border-primary [&>button]:bg-primary [&>button]:text-primary-foreground [&>button:hover]:bg-primary/85">
      <ConfirmInline
        label={label}
        confirmLabel={`${label} at ${head}`}
        pending={pending}
        onConfirm={() => onAccept({ versionNumber: version.number, headSha: version.headSha })}
      >
        {`This records your decision. Nothing is merged; check on GitHub that the pull request head is ${head}, then merge it there.`}
      </ConfirmInline>
    </div>
  )
}

/** The Design workspace: files, the version, its preview with pins, and the comments. */
export function DesignPage({
  designs,
  design,
  version,
  compare,
  mode,
  selectedVersion,
  actions,
  pickup,
  comparing = null,
  founder = null,
  versionError = null,
  onRetryVersion,
  specOptions = [],
  requestDisabledReason = null,
}: DesignPageProps) {
  const selected = design.versions.find((v) => v.number === selectedVersion) ?? null
  const [placed, setPlaced] = useState<{ version: number; x: number; y: number } | null>(null)
  const [active, setActive] = useState<number | null>(null)
  // A pin belongs to the version it was placed on.
  const draft = placed && placed.version === selectedVersion ? { x: placed.x, y: placed.y } : null
  useEffect(() => {
    setActive(null)
  }, [selectedVersion])

  const pr = selected?.pullRequest ?? null
  const caption = selected
    ? selected.moved && pr?.headSha
      ? `Preview is of ${sha7(selected.headSha)}; the pull request moved to ${sha7(pr.headSha)}. The pull request on GitHub is the source of truth.`
      : `Preview of v${selected.number} at ${sha7(selected.headSha)}`
    : undefined
  const busy = actions.pending !== null

  let preview: React.ReactNode
  if (selected === null) {
    preview = (
      <PreviewFrame>
        <p className="m-0 text-sm text-soft">Nothing to preview yet.</p>
      </PreviewFrame>
    )
  } else if (compare !== null) {
    preview = <DesignDiff from={compare.from} to={compare.to} repo={design.repo} />
  } else if (comparing !== null) {
    preview = (
      <section aria-label="Comparison">
        <LoadingBlock label="the comparison" />
      </section>
    )
  } else if (mode === "link-out") {
    preview = (
      <DesignPreview
        mode="link-out"
        name={design.name}
        versionNumber={selected.number}
        content={null}
        pins={[]}
        draft={null}
        onPlace={() => {}}
        onPick={() => {}}
        fileUrl={githubFileUrl(design.repo, selected.branch, design.path)}
        pullRequestUrl={pr ? githubPullUrl(design.repo, pr.number) : null}
        caption={caption}
      />
    )
  } else if (version === null) {
    preview = (
      <PreviewFrame caption={caption}>
        {versionError ? (
          <div role="alert" className="flex flex-col items-start gap-2">
            <p className="m-0 text-sm text-destructive">{versionError}</p>
            {onRetryVersion ? (
              <Button
                type="button"
                variant="outline"
                className="min-h-touch border-input px-4"
                onClick={onRetryVersion}
              >
                Retry
              </Button>
            ) : null}
          </div>
        ) : (
          <LoadingBlock label="the file" />
        )}
      </PreviewFrame>
    )
  } else {
    preview = (
      <DesignPreview
        mode={mode}
        name={design.name}
        versionNumber={selected.number}
        content={version.content}
        pins={pinsFor(design, selected.number)}
        draft={draft}
        onPlace={(anchor) => setPlaced({ version: selected.number, ...anchor })}
        onPick={setActive}
        fileUrl={githubFileUrl(design.repo, selected.branch, design.path)}
        pullRequestUrl={pr ? githubPullUrl(design.repo, pr.number) : null}
        caption={caption}
      />
    )
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageHeader
        title={design.name}
        subtitle={selected ? `${design.path} · branch ${selected.branch}` : design.path}
        actions={
          selected ? (
            <>
              <VersionSwitch
                versions={design.versions.map((v) => v.number)}
                selected={selected.number}
                onSelect={actions.onSelectVersion}
              />
              {selected.number > 1 ? (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-touch border-input px-4"
                  aria-pressed={comparing !== null}
                  onClick={() => actions.onCompare(comparing === null ? selected.number - 1 : null)}
                >
                  {`Compare with v${selected.number - 1}`}
                </Button>
              ) : null}
              <AcceptArea
                design={design}
                version={selected}
                founder={founder}
                pending={busy}
                onAccept={actions.onAccept}
              />
            </>
          ) : null
        }
      />
      {actions.error ? (
        <p role="alert" className="m-0 text-sm text-destructive wrap-anywhere">
          {actions.error}
        </p>
      ) : null}
      {design.status.state === "drafting" && pickup === "ask" ? (
        <p className="m-0 text-sm text-soft">
          Waiting for the agent. Ask it in Slack to pick up open requests.
        </p>
      ) : null}
      <div className="flex flex-wrap items-start gap-4">
        <div className="w-full min-w-0 sm:w-[220px] sm:shrink-0">
          <DesignFileNav
            designs={designs}
            currentSlug={design.slug}
            specOptions={specOptions}
            pending={actions.pending === "request"}
            disabledReason={requestDisabledReason}
            onRequestDesign={actions.onRequestDesign}
          />
        </div>
        <div className="min-w-0 basis-[420px] grow-[2]">{preview}</div>
        <div className="min-w-0 basis-[320px] grow">
          <CommentsPanel
            comments={design.comments}
            counts={design.counts}
            mode={mode}
            canComment={selected !== null}
            draft={mode === "image" ? draft : null}
            active={active}
            pending={actions.pending}
            onClearPin={() => setPlaced(null)}
            onComment={actions.onComment}
            onResolve={actions.onResolve}
          />
        </div>
      </div>
    </div>
  )
}
