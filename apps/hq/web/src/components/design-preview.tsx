import { type ReactNode, useId } from "react"

import { isAnchorValue, PinLayer, type PinItem, pinPosition } from "./pin-layer"

/** How a version's file is shown: an image with pins, text, a frame, or only a link to GitHub. */
export type RenderMode = "image" | "text" | "srcdoc" | "link-out"
export type RenderDecision = "srcdoc" | "image-text" | "link-out"
export type DesignExtension = "html" | "svg" | "md"

/**
 * The V7 spike's decision (plans/graph/phase-6/decisions/design-render.md): the CSP stays as pinned
 * (no frame), an svg is an image with pins, and md and html are text without pins.
 */
export const DESIGN_RENDER_DECISION: RenderDecision = "image-text"

export function renderModeFor(
  extension: DesignExtension,
  hasContent: boolean,
  decision: RenderDecision,
): RenderMode {
  if (!hasContent || decision === "link-out") return "link-out"
  if (extension === "svg") return "image"
  return decision === "srcdoc" && extension === "html" ? "srcdoc" : "text"
}

// ---- links to GitHub, built from parts hq validated (never from a payload) --------------------
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const REF = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/
const FILE = /^design\/[a-z0-9]+(?:-[a-z0-9]+)*\.(?:html|svg|md)$/

const refOk = (ref: string) => REF.test(ref) && ref.split("/").every((s) => s !== "." && s !== "..")
const encoded = (path: string) => path.split("/").map(encodeURIComponent).join("/")

export function githubFileUrl(repo: string, branch: string, path: string): string | null {
  if (!REPO.test(repo) || !refOk(branch) || !FILE.test(path)) return null
  return `https://github.com/${repo}/blob/${encoded(branch)}/${encoded(path)}`
}

export function githubPullUrl(repo: string, number: number): string | null {
  if (!REPO.test(repo) || !Number.isInteger(number) || number < 1) return null
  return `https://github.com/${repo}/pull/${number}`
}

export function githubCompareUrl(repo: string, from: string, to: string): string | null {
  if (!REPO.test(repo) || !refOk(from) || !refOk(to)) return null
  return `https://github.com/${repo}/compare/${encoded(from)}...${encoded(to)}`
}

export const LINK_BUTTON =
  "inline-flex min-h-touch items-center rounded-control border-2 border-input px-4 text-sm font-bold text-foreground hover:bg-accent"

/** The panel every preview state sits in. */
export function PreviewFrame({ children, caption }: { children: ReactNode; caption?: string }) {
  return (
    <section
      aria-label="Preview"
      className="flex min-w-0 flex-col items-center justify-center gap-3 rounded-card border border-border bg-muted bg-[radial-gradient(var(--track)_1px,transparent_1px)] bg-size-[16px_16px] px-6 py-8"
    >
      {children}
      {caption ? (
        <p className="m-0 max-w-full text-center font-mono text-xs text-faint wrap-anywhere">
          {caption}
        </p>
      ) : null}
    </section>
  )
}

export interface DesignPreviewProps {
  mode: RenderMode
  name: string
  versionNumber: number
  /** The file as hq stored it (null: none stored). */
  content: string | null
  /** Pins of the comments that belong on this version; drawn only on an image. */
  pins: PinItem[]
  /** The pin being placed, before Send. */
  draft: { x: number; y: number } | null
  onPlace(anchor: { x: number; y: number }): void
  onPick(number: number): void
  /** `https://github.com/<repo>/blob/...`, or null when a part is not valid. */
  fileUrl: string | null
  pullRequestUrl: string | null
  /** Which head the preview shows. */
  caption?: string
}

const snap = (percent: number) => Math.min(100, Math.max(0, Math.round(percent / 5) * 5))

/**
 * One version's file. Nothing here ever becomes markup: an svg is the `src` of an `<img>` (a
 * data url the browser draws as a picture, with no script), md and html are the text of a `<pre>`,
 * and there is no frame. Pins are drawn on an image only.
 */
export function DesignPreview({
  mode,
  name,
  versionNumber,
  content,
  pins,
  draft,
  onPlace,
  onPick,
  fileUrl,
  pullRequestUrl,
  caption,
}: DesignPreviewProps) {
  const pinHelpId = useId()
  if (mode === "image" && content !== null) {
    return (
      <PreviewFrame caption={caption}>
        <div className="relative w-full max-w-lg">
          <button
            type="button"
            aria-label="Place a pin"
            aria-describedby={pinHelpId}
            className="block min-h-touch w-full cursor-crosshair rounded-card border-0 bg-transparent p-0"
            onClick={(event) => {
              // A keyboard activation has no pointer (detail 0): it sends an unpinned comment.
              if (event.detail === 0) return
              const box = event.currentTarget.getBoundingClientRect()
              if (box.width <= 0 || box.height <= 0) return
              onPlace({
                x: snap(((event.clientX - box.left) / box.width) * 100),
                y: snap(((event.clientY - box.top) / box.height) * 100),
              })
            }}
          >
            <img
              alt={`${name} v${versionNumber}`}
              src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`}
              className="block h-auto w-full rounded-card"
            />
          </button>
          <span id={pinHelpId} className="sr-only">
            Click or tap the picture to pin a comment to that spot. Enter and Space do not place a
            pin: write the comment below to send it without a pin.
          </span>
          <PinLayer pins={pins} onPick={onPick} />
          {draft && isAnchorValue(draft.x) && isAnchorValue(draft.y) ? (
            <span
              data-testid="draft-pin"
              aria-hidden="true"
              className={`pointer-events-none absolute ${pinPosition(draft.x, draft.y).left} ${pinPosition(draft.x, draft.y).top} size-7 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-dashed border-primary bg-primary/30`}
            />
          ) : null}
        </div>
      </PreviewFrame>
    )
  }
  // `srcdoc` is chosen only by a decision this build does not take (a frame needs a CSP change):
  // if a record ever says so, the file is still shown as text, never as a frame.
  if ((mode === "text" || mode === "srcdoc") && content !== null) {
    return (
      <PreviewFrame caption={caption}>
        <div className="flex w-full min-w-0 flex-col gap-2">
          <section
            tabIndex={0}
            aria-label={`Source of ${name} v${versionNumber}`}
            className="max-h-[32rem] w-full min-w-0 overflow-auto rounded-control border border-border bg-background p-3"
          >
            <pre className="m-0 font-mono text-xs whitespace-pre-wrap text-soft wrap-anywhere">
              {content}
            </pre>
          </section>
          <p className="m-0 text-xs text-faint">
            Shown as source. Pins are available on svg designs.
          </p>
        </div>
      </PreviewFrame>
    )
  }
  return (
    <PreviewFrame caption={caption}>
      <div className="flex flex-col items-center gap-3 text-center">
        <p className="m-0 text-sm text-soft">
          Preview not available here. Open the file on GitHub.
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          {fileUrl ? (
            <a href={fileUrl} target="_blank" rel="noopener noreferrer" className={LINK_BUTTON}>
              Open the file on GitHub
            </a>
          ) : null}
          {pullRequestUrl ? (
            <a
              href={pullRequestUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={LINK_BUTTON}
            >
              Open the pull request on GitHub
            </a>
          ) : null}
        </div>
      </div>
    </PreviewFrame>
  )
}
