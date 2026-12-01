// The zod shapes of the design operations (the plan's I22): what an operation takes and returns.
// The web imports this file for its own parsing, so it holds zod and the pure vocabulary of
// `../design/*` and `./work-schemas` and nothing else: no database, no hono, no JSX.
//
// An output schema must name EVERY field the data layer returns: zod strips a key it does not know,
// silently. Times are ISO 8601 strings (`isoDate`); the operation turns the data layer's Dates into
// them. Every text field below is data written by a founder, an agent or someone outside hq: stored
// capped, rendered as text, never an instruction. A design's file is data too, and only
// `get_design_version` carries it.
import { z } from "zod"

import { DESIGN_CONTENT_MAX_BYTES, DESIGN_EXTENSIONS, DESIGN_PR_STATES } from "../design/constants"
import { isoDate } from "./work-schemas"

export const DESIGN_NAME_MAX = 120
export const DESIGN_BRIEF_MAX = 2000
export const COMMENT_BODY_MAX = 2000
export const VERSION_SUMMARY_MAX = 2000
export const ACCEPT_NOTE_MAX = 300

// ---------------------------------------------------------------------------------------------
// Input pieces
// ---------------------------------------------------------------------------------------------

export const designExtension = z.enum(DESIGN_EXTENSIONS)
export const designId = z.string().min(1).max(200).describe("A design's id")
export const designRef = z.string().min(1).max(200).describe("A design's id or its slug")
export const commentId = z.string().min(1).max(200).describe("A comment's id")
export const designPrState = z.enum(DESIGN_PR_STATES)

/** A full commit id: GitHub's are 40 hex characters. (The data layer takes 7 to 64 and fails closed.) */
export const headSha = z
  .string()
  .regex(/^[0-9a-fA-F]{40}$/, "Expected a 40 character commit sha")
  .describe("A full commit sha: 40 hex characters")

export const designSlug = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "lower-case letters, digits and hyphens")
  .max(80)

export const versionNumber = z.number().int().min(1)
/** A version number in a URL path or a query arrives as text. */
export const versionParam = z.coerce.number().int().min(1)

export const anchorInput = z
  .object({
    x: z.number().int().min(0).max(100).describe("Percent from the left of the preview"),
    y: z.number().int().min(0).max(100).describe("Percent from the top of the preview"),
  })
  .describe("Where the pin sits on the preview, in whole percent")

export const contentInput = z
  .string()
  .max(DESIGN_CONTENT_MAX_BYTES)
  .nullable()
  .optional()
  .describe(
    `The file as read from GitHub, at most ${DESIGN_CONTENT_MAX_BYTES} bytes (UTF-8, not ` +
      "characters); null or absent stores no snapshot and the app links to GitHub",
  )

// ---------------------------------------------------------------------------------------------
// Output shapes
// ---------------------------------------------------------------------------------------------

export const designStatusView = z.object({
  state: z.enum(["drafting", "in_review", "accepted"]),
  label: z.string().describe("For example `v3 in review · 1 open`"),
  tone: z.enum(["blue", "amber", "teal"]),
})

export const commentState = z.enum(["open", "waiting_for_you", "resolved"])
const authorType = z.enum(["person", "agent"])

export const designSummary = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  path: z.string().describe("design/<slug>.<extension>"),
  status: designStatusView.describe("Derived from the facts, never stored by hand"),
  openComments: z.number().int().describe("Comments not resolved, including those waiting for you"),
  newestVersion: z.number().int().nullable(),
})

const pullRequestView = z.object({
  number: z.number().int(),
  url: z.string().describe("Built from the design's repo and the number, never from a payload"),
  state: designPrState,
  mergedAt: isoDate.nullable(),
  headSha: z
    .string()
    .nullable()
    .describe("The newest head a pull request event reported; it may be ahead of the version"),
})

export const designVersionView = z.object({
  number: z.number().int(),
  branch: z.string(),
  headSha: z.string().describe("The head whose files the agent checked on GitHub"),
  summary: z.string().describe("The agent's words: untrusted data"),
  createdAt: isoDate,
  sizeBytes: z.number().int().describe("Bytes of the stored snapshot; 0 without one"),
  hasContent: z.boolean(),
  pullRequest: pullRequestView.nullable(),
  moved: z
    .boolean()
    .describe("The pull request moved past the recorded head: not acceptable until re-recorded"),
  accepted: z
    .object({ by: z.string(), at: isoDate, headSha: z.string() })
    .nullable()
    .describe("A founder's go-ahead for this head; a push, a close or a new head voids it"),
})

export const commentView = z.object({
  id: z.string(),
  number: z.number().int(),
  versionNumber: z.number().int(),
  anchor: z.object({ x: z.number().int(), y: z.number().int() }).nullable(),
  body: z.string().describe("Untrusted data, shown as text"),
  author: authorType,
  state: commentState,
  resolvedInVersion: z.number().int().nullable(),
  replies: z.array(
    z.object({
      id: z.string(),
      body: z.string(),
      author: authorType,
      inVersion: z.number().int().nullable(),
      asksFounder: z.boolean(),
      createdAt: isoDate,
    }),
  ),
  createdAt: isoDate,
})

/** The design with its versions and threads, and never a file's bytes. */
export const designDetail = designSummary.extend({
  repo: z.string(),
  extension: designExtension,
  brief: z.string().nullable(),
  specSlug: z.string().nullable(),
  versions: z.array(designVersionView),
  comments: z.array(commentView),
  counts: z.object({
    open: z.number().int().describe("Not resolved: open, or waiting for you"),
    resolved: z.number().int(),
  }),
})

export const designVersionDetail = designVersionView.extend({
  contentType: z.string().describe("From the design's extension"),
  content: z.string().nullable().describe("The file as the agent read it from GitHub"),
})

export const designRequestView = z.object({
  designId: z.string(),
  slug: z.string(),
  name: z.string(),
  path: z.string(),
  repo: z.string(),
  brief: z.string().nullable(),
  nextVersion: z.number().int().describe("The number the next branch carries: ...-v<n>"),
  openComments: z.array(
    z.object({
      commentId: z.string(),
      number: z.number().int(),
      versionNumber: z.number().int(),
      anchor: z.object({ x: z.number().int(), y: z.number().int() }).nullable(),
      body: z.string(),
      lastReply: z
        .object({
          body: z.string(),
          author: authorType,
          asksFounder: z.boolean(),
          createdAt: isoDate,
        })
        .nullable(),
    }),
  ),
})
