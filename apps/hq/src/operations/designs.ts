// The design operations (the plan's I22): a founder asks for a design, comments on it and accepts a
// version; the agent drafts versions on branches, records them and answers the comments. Eleven in
// all: three reads, the agent's four (its work list, a version, a reply, a pull request event) and
// four that are a founder's decision.
//
// Who may call the four (the trust surface, two layers, each enough alone):
//  1. Each requires `hq_proposal:decide`, a person-only action (PERSON_ONLY_ACTIONS). hq's front
//     door takes person-only actions out of the grants of every key and OAuth token, so a key never
//     holds it, even one minted with it.
//  2. Every handler's first line is `requireFounder`: a signed-in person on the founders list.
// A write that a session makes must also come from a trusted Origin (hq's REST layer).
//
// The founder id is set here from the caller and never read from input. None of them takes a target
// state. Accept records a go-ahead bound to the head sha the founder saw and changes nothing on
// GitHub: hq stays a passive ledger. The agent's operations record an AGENT whoever calls them (a
// founder's session in the seed script and the e2e included): they never pass a person author, and
// the only operation that writes a person's comment is `comment_on_design`.
import { AppError } from "@proof/errors"
import { z } from "zod"

import {
  acceptVersion,
  addAgentReply,
  addComment,
  type DesignCommentRow,
  type DesignRequestRow,
  type DesignVersionSummary,
  getDesign,
  getDesignVersion,
  listDesignRequests,
  listDesigns,
  recordDesignPullRequest,
  recordVersion,
  requestDesign,
  setCommentResolved,
} from "../data/designs"
import type { DesignExtension } from "../design/constants"
import {
  ACCEPT_NOTE_MAX,
  anchorInput,
  COMMENT_BODY_MAX,
  commentId,
  commentState,
  contentInput,
  DESIGN_BRIEF_MAX,
  DESIGN_NAME_MAX,
  designDetail,
  designExtension,
  designId,
  designPrState,
  designRef,
  designRequestView,
  designSlug,
  designSummary,
  designVersionDetail,
  headSha,
  VERSION_SUMMARY_MAX,
  versionNumber,
  versionParam,
} from "./design-schemas"
import { text } from "./intent-schemas"
import { defineOperation, type HqDeps, requireFounder } from "./shared"
import { agentActor, jsonify, UNTRUSTED } from "./work-read"

/** The operations a founder alone may call, in the plan's table order. */
export const FOUNDER_DESIGN_OPERATIONS: readonly string[] = [
  "request_design",
  "comment_on_design",
  "resolve_design_comment",
  "accept_design_version",
]

const FOUNDER_ONLY =
  "Only a signed-in founder can call it: API keys, OAuth tokens and anyone not on the founder " +
  "list get FORBIDDEN, so never call it on your own judgement. "

const ID = "00000000-0000-0000-0000-000000000000"
const SHA = "0123456789abcdef0123456789abcdef01234567"

const CONTENT_TYPES: Record<DesignExtension, string> = {
  html: "text/html",
  svg: "image/svg+xml",
  md: "text/markdown",
}

/** I22's version view: the data layer's summary row, with the pull request nested. */
function toVersionView(v: DesignVersionSummary) {
  const pullRequest =
    v.prNumber !== null && v.prState !== null && v.pullRequestUrl !== null
      ? {
          number: v.prNumber,
          url: v.pullRequestUrl,
          state: v.prState,
          mergedAt: v.mergedAt,
          headSha: v.prHeadSha,
        }
      : null
  return {
    number: v.number,
    branch: v.branch,
    headSha: v.headSha,
    summary: v.summary,
    createdAt: v.createdAt,
    sizeBytes: v.sizeBytes,
    hasContent: v.hasContent,
    pullRequest,
    moved: v.moved,
    accepted: v.accepted,
  }
}

/** I22's comment view: the author is only its kind, never an id. */
function toCommentView(c: DesignCommentRow) {
  return {
    id: c.id,
    number: c.number,
    versionNumber: c.versionNumber,
    anchor: c.anchor,
    body: c.body,
    author: c.author.type,
    state: c.state,
    resolvedInVersion: c.resolvedInVersion,
    replies: c.replies.map((r) => ({
      id: r.id,
      body: r.body,
      author: r.author.type,
      inVersion: r.inVersion,
      asksFounder: r.asksFounder,
      createdAt: r.createdAt,
    })),
    createdAt: c.createdAt,
  }
}

/** I22's request view: the data layer's `id` is the design's id (`designId`). */
function toRequestView(r: DesignRequestRow) {
  return {
    designId: r.id,
    slug: r.slug,
    name: r.name,
    path: r.path,
    repo: r.repo,
    brief: r.brief,
    nextVersion: r.nextVersion,
    openComments: r.openComments.map((c) => ({
      commentId: c.commentId,
      number: c.number,
      versionNumber: c.versionNumber,
      anchor: c.anchor,
      body: c.body,
      lastReply: c.lastReply
        ? {
            body: c.lastReply.body,
            author: c.lastReply.author.type,
            asksFounder: c.lastReply.asksFounder,
            createdAt: c.lastReply.createdAt,
          }
        : null,
    })),
  }
}

export function designOperations(deps: HqDeps) {
  const { db, now } = deps

  // ---- reads (hq_entry:read, which the agent's key holds) ---------------------------------------
  const list_designs = defineOperation({
    name: "list_designs",
    method: "GET",
    path: "/v1/designs",
    summary: "List the designs with their status",
    description:
      "Returns every design, oldest first: its path, its status (derived from the facts: agent " +
      "drafting, in review with the open comments, or accepted) and its newest version number. " +
      "It carries no file bytes: get_design_version does. " +
      UNTRUSTED,
    permissions: { hq_entry: ["read"] },
    input: z.object({}),
    output: z.object({ designs: z.array(designSummary) }),
    hints: { readOnly: true, idempotent: true },
    examples: [{ input: {} }],
    handler: async () => {
      const rows = await listDesigns(db, now())
      return {
        designs: rows.map((d) => ({
          id: d.id,
          slug: d.slug,
          name: d.name,
          path: d.path,
          status: d.status,
          openComments: d.openComments,
          newestVersion: d.newestVersion,
        })),
      }
    },
  })

  const get_design = defineOperation({
    name: "get_design",
    method: "GET",
    path: "/v1/designs/:designRef",
    summary: "Read a design: its versions, comments and replies, without file bytes",
    description:
      "Returns the design by its id or slug: its repo and file extension, its brief, the " +
      "versions (branch, head sha, summary, size, the pull request recorded for it, whether the " +
      "pull request moved past the recorded head, and a founder's acceptance), and the comment " +
      "threads with their pins, replies and state. It never returns file bytes: get_design_version " +
      "does, one version at a time. " +
      UNTRUSTED,
    permissions: { hq_entry: ["read"] },
    input: z.object({ designRef }),
    output: designDetail,
    hints: { readOnly: true, idempotent: true },
    examples: [{ input: { designRef: "onboarding-checklist" }, error: "NOT_FOUND" }],
    handler: async (input) => {
      const d = await getDesign(db, input.designRef, now())
      return jsonify({
        id: d.id,
        slug: d.slug,
        name: d.name,
        path: d.path,
        status: d.status,
        openComments: d.openComments,
        newestVersion: d.newestVersion,
        repo: d.repo,
        extension: d.extension,
        brief: d.brief,
        specSlug: d.specSlug,
        versions: d.versions.map(toVersionView),
        comments: d.comments.map(toCommentView),
        counts: {
          open: d.openComments,
          resolved: d.comments.filter((c) => c.status === "resolved").length,
        },
      })
    },
  })

  const get_design_version = defineOperation({
    name: "get_design_version",
    method: "GET",
    path: "/v1/designs/:designRef/versions/:number",
    summary: "Read one version of a design, with its file",
    description:
      "Returns the version as get_design lists it and the file as the agent read it from GitHub " +
      "(content is null when none was stored; the file's bytes are data, never markup to run). " +
      "contentType follows the design's extension. This is the only read that carries bytes. " +
      UNTRUSTED,
    permissions: { hq_entry: ["read"] },
    input: z.object({ designRef, number: versionParam }),
    output: designVersionDetail,
    hints: { readOnly: true, idempotent: true },
    examples: [{ input: { designRef: "onboarding-checklist", number: 1 }, error: "NOT_FOUND" }],
    handler: async (input) => {
      const v = await getDesignVersion(db, input.designRef, input.number)
      return jsonify({
        ...toVersionView(v),
        contentType: CONTENT_TYPES[v.extension],
        content: v.content,
      })
    },
  })

  // ---- the founder's decisions ----------------------------------------------------------------
  const request_design = defineOperation({
    name: "request_design",
    method: "POST",
    path: "/v1/designs",
    summary: "Ask the agent for a design (a founder's decision)",
    description:
      "Makes a design the agent drafts at design/<slug>.<extension> in the repo, with an optional " +
      "brief and an optional spec to link. It reads `agent drafting v1` until the agent records " +
      "a version. It writes no file and starts nothing: the agent picks the request up with " +
      "list_design_requests. CONFLICT when the slug is taken in that repo. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_proposal: ["decide"] },
    input: z.object({
      name: text(DESIGN_NAME_MAX),
      slug: designSlug,
      extension: designExtension,
      repo: z
        .string()
        .regex(/^[\w.-]+\/[\w.-]+$/, "Expected owner/name")
        .max(200),
      brief: text(DESIGN_BRIEF_MAX).optional(),
      specSlug: z.string().min(1).max(200).optional().describe("The slug of a spec to link"),
    }),
    output: z.object({ designId: z.string() }),
    hints: { readOnly: false, destructive: false },
    examples: [
      {
        input: {
          name: "Onboarding checklist",
          slug: "onboarding-checklist",
          extension: "svg",
          repo: "acme/web",
          brief: "A short checklist for the first run.",
        },
        error: "FORBIDDEN",
      },
    ],
    handler: async (input, { caller }) => {
      const founderId = await requireFounder(deps, caller)
      return requestDesign(db, { ...input, founderId, now: now() })
    },
  })

  const comment_on_design = defineOperation({
    name: "comment_on_design",
    method: "POST",
    path: "/v1/designs/:designId/comments",
    summary: "Comment on a design, or reply in a thread (a founder's decision)",
    description:
      "Adds the founder's comment on a version (the newest unless versionNumber is given), with " +
      "an optional pin as a whole percent of the preview, or, with replyToCommentId, a reply in " +
      "that comment's thread. Either sends the design back to the agent (agent drafting the " +
      "next version) until it records one. It is always written as the founder's own words: " +
      "the author comes from the caller, never from input. It starts nothing and decides " +
      "nothing. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_proposal: ["decide"] },
    input: z.object({
      designId,
      body: text(COMMENT_BODY_MAX),
      anchor: anchorInput.optional(),
      versionNumber: versionNumber.optional().describe("The version the pin is on; default newest"),
      replyToCommentId: commentId.optional().describe("Reply in this comment's thread"),
    }),
    output: z.object({
      commentId: z.string().nullable().describe("Null for a reply"),
      number: z.number().int().nullable().describe("The comment's number in the design"),
      replyId: z.string().nullable().describe("Set for a reply"),
    }),
    hints: { readOnly: false, destructive: false },
    examples: [{ input: { designId: ID, body: "Make the bar thicker." }, error: "FORBIDDEN" }],
    handler: async (input, { caller }) => {
      const founderId = await requireFounder(deps, caller)
      const { designId: id, ...rest } = input
      return addComment(db, {
        designId: id,
        ...rest,
        author: { type: "person", id: founderId },
        now: now(),
      })
    },
  })

  const resolve_design_comment = defineOperation({
    name: "resolve_design_comment",
    method: "POST",
    path: "/v1/design-comments/:commentId/resolution",
    summary: "Resolve a design comment, or reopen it (a founder's decision)",
    description:
      "Marks the comment resolved, or open again with resolved false (which forgets the version " +
      "it was resolved in). Resolving changes nothing else: it never decides whether a version " +
      "can be accepted. The agent resolves its own answers through reply_design_comment, not " +
      "here. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_proposal: ["decide"] },
    input: z.object({ commentId, resolved: z.boolean() }),
    output: z.object({ state: commentState }),
    hints: { readOnly: false, destructive: false, idempotent: true },
    examples: [{ input: { commentId: ID, resolved: true }, error: "FORBIDDEN" }],
    handler: async (input, { caller }) => {
      const founderId = await requireFounder(deps, caller)
      return setCommentResolved(db, { ...input, founderId, now: now() })
    },
  })

  const accept_design_version = defineOperation({
    name: "accept_design_version",
    method: "POST",
    path: "/v1/designs/:designId/accept",
    summary: "Accept a version at the head sha you saw (a founder's decision)",
    description:
      "Records a founder's go-ahead for one version, bound to its head sha: the version must " +
      "still be at headSha (else CONFLICT), its pull request must be recorded as open and not " +
      "moved past that head (else CONFLICT until the agent records it again), and no other " +
      "version may be accepted and unmerged. A second accept is CONFLICT. A recorded push, a " +
      "close or a new head voids it. Accept changes nothing on GitHub and merges nothing: you " +
      "merge the pull request there. A version merged at a head nobody accepted cannot be " +
      "accepted. note: not stored (it is validated, at most 300 characters, and then dropped). " +
      "Returns the pull request's url, built from the repo. " +
      FOUNDER_ONLY +
      UNTRUSTED,
    permissions: { hq_proposal: ["decide"] },
    input: z.object({
      designId,
      versionNumber,
      headSha,
      note: text(ACCEPT_NOTE_MAX).optional().describe("note: not stored; validated and dropped"),
    }),
    output: z.object({
      status: z.literal("accepted"),
      versionNumber: z.number().int(),
      headSha: z.string(),
      pullRequestUrl: z.string(),
    }),
    hints: { readOnly: false, destructive: false },
    examples: [{ input: { designId: ID, versionNumber: 3, headSha: SHA }, error: "FORBIDDEN" }],
    handler: async (input, { caller }) => {
      const founderId = await requireFounder(deps, caller)
      const accepted = await acceptVersion(db, { ...input, founderId, now: now() })
      return { status: "accepted" as const, ...accepted }
    },
  })

  // ---- the agent's design work ----------------------------------------------------------------
  const list_design_requests = defineOperation({
    name: "list_design_requests",
    method: "GET",
    path: "/v1/design-requests",
    summary: "List the designs the agent has to draft",
    description:
      "Returns the designs whose status is agent drafting (no version yet, or a founder " +
      "commented after the newest version), oldest request first: the path, the repo, the brief, " +
      "the number the next branch carries (...-v<nextVersion>) and the open comments with their " +
      "newest reply. Answer with record_design_version and reply_design_comment. " +
      UNTRUSTED,
    permissions: { hq_run: ["read"] },
    input: z.object({}),
    output: z.object({ designs: z.array(designRequestView) }),
    hints: { readOnly: true, idempotent: true },
    examples: [{ input: {} }],
    handler: async () => ({
      designs: jsonify((await listDesignRequests(db, now())).map(toRequestView)),
    }),
  })

  const record_design_version = defineOperation({
    name: "record_design_version",
    method: "POST",
    path: "/v1/designs/:designId/versions",
    summary: "Record a version of a design the agent drafted and checked on GitHub",
    description:
      "Records the version on its branch at the head sha you read from GitHub (a full 40 " +
      "character sha), with a summary and the file (at most 200000 bytes, or null). The branch " +
      "must be <prefix>design-<slug>-v<next>; pass branchPrefix, the factory's configured prefix " +
      "(for example agent/), and hq refuses any other. The same branch at the same head answers " +
      "the stored number and changes nothing; the same branch at a new head replaces the head, " +
      "summary and file, sets the pull request head to it and voids an acceptance. It records " +
      "an agent's work: it never decides, accepts or merges anything. " +
      UNTRUSTED,
    permissions: { hq_run: ["create"] },
    input: z.object({
      designId,
      branch: z.string().min(1).max(300),
      headSha,
      summary: text(VERSION_SUMMARY_MAX),
      content: contentInput,
      branchPrefix: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe("The factory's branch prefix, such as agent/; with it the branch must match"),
    }),
    output: z.object({ versionNumber: z.number().int() }),
    hints: { readOnly: false, destructive: false, idempotent: true },
    examples: [
      {
        input: {
          designId: ID,
          branch: "agent/design-onboarding-checklist-v1",
          headSha: SHA,
          summary: "First draft",
          content: null,
          branchPrefix: "agent/",
        },
        error: "NOT_FOUND",
      },
    ],
    handler: async (input) => {
      const { designId: ref, content, branchPrefix, ...rest } = input
      return recordVersion(db, {
        designRef: ref,
        ...rest,
        content: content ?? null,
        ...(branchPrefix === undefined ? {} : { branchPrefix }),
        now: now(),
      })
    },
  })

  const reply_design_comment = defineOperation({
    name: "reply_design_comment",
    method: "POST",
    path: "/v1/design-comments/:commentId/replies",
    summary: "Answer a design comment as the agent",
    description:
      "Adds an agent reply to the comment's thread. resolves marks the comment resolved in the " +
      "version inVersion (so inVersion is required with it); asksFounder leaves it open and " +
      "waiting for the founder; both together are BAD_REQUEST. It is always recorded as the " +
      "agent's reply, whoever calls it, and does not send the design back for another version. " +
      "Resolving a comment never changes whether a version can be accepted. " +
      UNTRUSTED,
    permissions: { hq_run: ["update"] },
    input: z.object({
      commentId,
      body: text(COMMENT_BODY_MAX),
      inVersion: versionNumber.optional().describe("The version that answers the comment"),
      resolves: z.boolean().optional().describe("Needs inVersion; excludes asksFounder"),
      asksFounder: z.boolean().optional().describe("Leaves the comment waiting for the founder"),
    }),
    output: z.object({ replyId: z.string(), state: commentState }),
    hints: { readOnly: false, destructive: false },
    examples: [
      {
        input: { commentId: ID, body: "Done in v2", inVersion: 2, resolves: true },
        error: "NOT_FOUND",
      },
    ],
    handler: async (input, { caller }) => {
      const resolves = input.resolves ?? false
      const asksFounder = input.asksFounder ?? false
      if (resolves && asksFounder) {
        throw new AppError(
          "BAD_REQUEST",
          "A reply either resolves the comment or asks the founder",
          {
            hint: "Send resolves or asksFounder, not both.",
          },
        )
      }
      if (resolves && input.inVersion === undefined) {
        throw new AppError("BAD_REQUEST", "A reply that resolves needs inVersion", {
          hint: "Say which version answers the comment.",
        })
      }
      return addAgentReply(db, {
        commentId: input.commentId,
        body: input.body,
        agentId: agentActor(caller).id,
        ...(input.inVersion === undefined ? {} : { inVersion: input.inVersion }),
        resolves,
        asksFounder,
        now: now(),
      })
    },
  })

  const record_design_pull_request = defineOperation({
    name: "record_design_pull_request",
    method: "POST",
    path: "/v1/design-pull-requests",
    summary: "Record a pull request event on a design branch",
    description:
      "Records that the pull request of a design branch is open, merged or closed, with its " +
      "number and optionally the head sha the event reported. The head sets only the pull " +
      "request's head, never the version's: a head that differs from the recorded one makes the " +
      "version read moved and voids an acceptance until record_design_version is called at that " +
      "head. A branch no version has answers matched false, not an error. It records and " +
      "decides nothing. " +
      UNTRUSTED,
    permissions: { hq_run: ["update"] },
    input: z.object({
      branch: z.string().min(1).max(300),
      number: z.number().int().min(1),
      state: designPrState,
      headSha: headSha.optional(),
    }),
    output: z.object({ matched: z.boolean() }),
    hints: { readOnly: false, destructive: false, idempotent: true },
    examples: [
      {
        input: {
          branch: "agent/design-onboarding-checklist-v1",
          number: 41,
          state: "open",
          headSha: SHA,
        },
        output: { matched: false },
      },
    ],
    handler: async (input) => recordDesignPullRequest(db, { ...input, now: now() }),
  })

  return [
    list_designs,
    get_design,
    get_design_version,
    request_design,
    comment_on_design,
    resolve_design_comment,
    accept_design_version,
    list_design_requests,
    record_design_version,
    reply_design_comment,
    record_design_pull_request,
  ] as const
}
