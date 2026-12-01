import type { DesignRequest, SpecDetail, SpecFields } from "../hq/client.js"
import { SPEC_LIMITS } from "../hq/client.js"

/**
 * What drafts a spec refinement or a design version, as a seam, and the deterministic fakes that
 * tests and the acceptance journeys use in place of a model.
 *
 * @remarks
 * The production drafters are the orchestrator following the `refining-specs` and
 * `drafting-designs` skills with the six `hq__` work tools (and `run_implementer` for a design
 * file): there is no model call in this file, and a fake never reaches GitHub or hq. A drafter's
 * output is a draft only: a spec draft becomes a pending proposal a founder decides, and a design
 * draft reaches hq only after `record_design_draft` re-reads the pull request from GitHub.
 */

export interface SpecDrafter {
  draft(input: {
    spec: SpecDetail
    instructions: string | null
  }): Promise<{ title: string; fields: SpecFields; reason: string }>
}

export interface DesignDrafter {
  draft(input: { request: DesignRequest }): Promise<{
    summary: string
    content: string
    replies: { commentId: string; body: string; resolves: boolean; asksFounder: boolean }[]
  }>
}

/**
 * The spec's fields with one step appended (`refine-<n>`, role builder). The founder's
 * instructions are not read: they are data, and a deterministic fake has no use for them. A spec
 * that cannot be read, or already has the most steps a spec may, is an error rather than a draft
 * hq would refuse.
 */
export const fakeSpecDrafter: SpecDrafter = {
  draft: ({ spec }) => {
    if (!spec.readable || spec.fields === null) {
      return Promise.reject(new Error("The spec cannot be read, so it cannot be refined."))
    }
    const { fields } = spec
    if (fields.steps.length >= SPEC_LIMITS.steps) {
      return Promise.reject(new Error("The spec already has the most steps a spec may have."))
    }
    const taken = new Set(fields.steps.map((step) => step.key))
    let n = fields.steps.length + 1
    while (taken.has(`refine-${n}`)) n += 1
    return Promise.resolve({
      title: spec.title,
      fields: {
        ...fields,
        steps: [
          ...fields.steps,
          { key: `refine-${n}`, text: "Address the refinement request", role: "builder" },
        ],
      },
      reason: "Deterministic fake refinement",
    })
  },
}

const MARKUP_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}
/** A name is text, never markup. */
const escapeMarkup = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => MARKUP_ESCAPES[c] ?? c)

/** The design's extension, from its path (`design/<slug>.<ext>`). */
function extensionOf(path: string): "svg" | "html" | "md" {
  const match = /\.(svg|html|md)$/.exec(path)
  if (!match?.[1]) throw new Error(`Not a design path: ${path}`)
  return match[1] as "svg" | "html" | "md"
}

/** The file for a design named `name`, in the markup its extension calls for. */
function fakeContent(name: string, extension: "svg" | "html" | "md"): string {
  const safe = escapeMarkup(name)
  if (extension === "svg") {
    return (
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800" width="1200" height="800">' +
      `<title>${safe}</title>` +
      '<rect width="1200" height="800" fill="#ffffff"/>' +
      `<text x="60" y="120" font-size="48" fill="#111111">${safe}</text>` +
      "</svg>"
    )
  }
  if (extension === "html") return `<html><body><h1>${safe}</h1></body></html>`
  return `# ${name.replace(/[\r\n]+/g, " ")}\n`
}

/**
 * A design version with no model: the summary `Fake draft of <slug> v<n>`, svg markup when the
 * design's file is svg, the html page when it is html, markdown when it is md, and a reply for
 * each open comment: resolved, except the last open comment, which asks the founder.
 */
export const fakeDesignDrafter: DesignDrafter = {
  draft: ({ request }) => {
    const content = fakeContent(request.name, extensionOf(request.path))
    const last = request.openComments.length - 1
    return Promise.resolve({
      summary: `Fake draft of ${request.slug} v${request.nextVersion}`,
      content,
      replies: request.openComments.map((comment, index) => ({
        commentId: comment.commentId,
        body: `Fake reply to comment ${comment.number}`,
        resolves: index !== last,
        asksFounder: index === last,
      })),
    })
  },
}
