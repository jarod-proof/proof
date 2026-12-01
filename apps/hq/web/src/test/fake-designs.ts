import { z } from "zod"

import { commentState, designStatus } from "../../../src/design/status"
import {
  ACCEPT_NOTE_MAX,
  anchorInput,
  COMMENT_BODY_MAX,
  commentId as commentIdInput,
  DESIGN_BRIEF_MAX,
  DESIGN_NAME_MAX,
  designExtension,
  designId as designIdInput,
  designRef as designRefInput,
  designSlug,
  headSha as headShaInput,
  versionNumber,
  versionParam,
} from "../../../src/operations/design-schemas"
import { text } from "../../../src/operations/intent-schemas"
import type { CommentView, DesignDetail, DesignVersion } from "../api/schemas"
import { waitsForFounder } from "../lib/design-waiting"
import {
  acceptedReplySchema,
  commentedReplySchema,
  createdDesignSchema,
  designDetailSchema,
  designsReplySchema,
  designVersionDetailSchema,
  resolvedReplySchema,
} from "../api/schemas"
import type { FakeHqState } from "./fake-hq"
import { keySet, strictOf } from "./strict"

// The designs half of the fake of hq: the seven routes the app calls (the list, one design, one
// version with its file, and the four founder decisions of hq's operations/designs.ts), with hq's
// own order of refusals, hq's own input checks (the same zod pieces) and the data layer's own
// words, and the coherent change each decision makes to the design, its comments, its status and
// the status counts. Every value a decision sets was read from a real hq (web-contract.test.ts
// compares them row by row), not guessed.
//
// The agent's operations (list_design_requests, record_design_version, reply_design_comment,
// record_design_pull_request) are NOT here: the app has no client method for them, so a call to one
// is a 404 and a violation. Accept records the founder's go-ahead and changes nothing else; the
// `note` of an accept is validated and then dropped, exactly as hq drops it.

type Env = {
  state: FakeHqState
  json: (status: number, body: unknown) => Response
  appError: (status: number, code: string, message: string, hint?: string) => Response
  /** A fixture or a call hq would never see: a FakeHqError, recorded when `record` (a request in flight). */
  fail: (message: string, record: boolean) => never
  /** hq's clock: ISO time, one second later on every call. */
  clock: () => string
  /** Every count the status carries, after a change. */
  sync: () => void
}

export interface DesignRoute {
  write: boolean
  run: (search: URLSearchParams, body: Record<string, unknown>) => Response
}

/** The paths hq serves for a design operation the app has no client method for. */
const UNROUTED: [string, RegExp][] = [
  ["GET", /^\/v1\/design-requests$/],
  ["POST", /^\/v1\/designs\/[^/]+\/versions$/],
  ["POST", /^\/v1\/design-comments\/[^/]+\/replies$/],
  ["POST", /^\/v1\/design-pull-requests$/],
]
export const isUnroutedDesignPath = (method: string, path: string): boolean =>
  UNROUTED.some(([m, re]) => m === method && re.test(path))

// ---- the strict shapes hq answers, key for key -------------------------------------------------
export const designsStrict = strictOf(designsReplySchema)
export const designStrict = strictOf(designDetailSchema)
export const designVersionStrict = strictOf(designVersionDetailSchema)
export const createdDesignStrict = strictOf(createdDesignSchema)
export const commentedStrict = strictOf(commentedReplySchema)
export const resolvedStrict = strictOf(resolvedReplySchema)
export const acceptedStrict = strictOf(acceptedReplySchema)

const CONTENT_TYPES = { html: "text/html", svg: "image/svg+xml", md: "text/markdown" } as const

/**
 * The count get_factory_status carries for designs: the ones that wait for the founder, by hq's own
 * rule (`waitsForFounder`: in review, except a newest version merged and never accepted).
 */
export const designsWaitingOf = (designs: readonly DesignDetail[]): number =>
  designs.filter(waitsForFounder).length

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const REPO = /^[\w.-]+\/[\w.-]+$/
const bytesOf = (text: string) => new TextEncoder().encode(text).length

const inputs = {
  get: z.object({ designRef: designRefInput }),
  version: z.object({ designRef: designRefInput, number: versionParam }),
  request: z.object({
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
  comment: z.object({
    designId: designIdInput,
    body: text(COMMENT_BODY_MAX),
    anchor: anchorInput.optional(),
    versionNumber: versionNumber.optional(),
    replyToCommentId: commentIdInput.optional(),
  }),
  resolve: z.object({ commentId: commentIdInput, resolved: z.boolean() }),
  accept: z.object({
    designId: designIdInput,
    versionNumber,
    headSha: headShaInput,
    note: text(ACCEPT_NOTE_MAX).optional(),
  }),
}

export function designRoutes(env: Env) {
  const { state, json, appError } = env
  let seq = 0
  const uuid = () => `00000000-0000-4000-b000-${(0xf00000000000 + ++seq).toString(16)}`
  const invalid = (error: z.ZodError) => appError(400, "BAD_REQUEST", z.prettifyError(error))
  const bad = (message: string, hint?: string) => appError(400, "BAD_REQUEST", message, hint)
  const notFound = (what: string) => appError(404, "NOT_FOUND", `${what} not found`)
  const mustBeUuid = (field: string, value: string) =>
    UUID.test(value) ? null : bad(`${field} must be a uuid`)

  // ---- what a design's status is made of ----------------------------------------------------------
  const isOpen = (c: CommentView) => c.state !== "resolved"

  /** A comment's state, by hq's own rule: resolved wins; an agent's last reply that asks waits for you. */
  const stateOfComment = (c: CommentView, resolved: boolean): CommentView["state"] => {
    const last = c.replies.at(-1)
    return commentState({
      status: resolved ? "resolved" : "open",
      lastReply: last ? { author: last.author, asksFounder: last.asksFounder } : null,
    })
  }

  /**
   * When a founder last asked for more. hq keeps it on the design and no view carries it: the fake
   * holds it beside the designs. A fake that starts from a reply (the contract test) recovers it
   * from the status: a design drafting after versions was asked for more after the newest of them
   * (and after an acceptance, which a later request reopens).
   */
  function revisionOf(d: DesignDetail): Date | null {
    const held = state.designRevisions[d.id]
    if (held !== undefined) return held === null ? null : new Date(held)
    if (d.status.state !== "drafting" || d.versions.length === 0) return null
    const times = d.versions.flatMap((v) => [
      Date.parse(v.createdAt),
      v.accepted ? Date.parse(v.accepted.at) : 0,
    ])
    return new Date(Math.max(...times) + 1)
  }

  function statusOf(d: DesignDetail): DesignDetail["status"] {
    const newest = d.versions.reduce<DesignVersion | null>(
      (a, v) => (!a || v.number > a.number ? v : a),
      null,
    )
    const accepted = d.versions
      .filter((v) => v.accepted)
      .reduce<DesignVersion | null>(
        (a, v) =>
          !a || Date.parse(v.accepted?.at ?? "") > Date.parse(a.accepted?.at ?? "") ? v : a,
        null,
      )
    return designStatus({
      versions: d.versions.length,
      newestVersionAt: newest ? new Date(newest.createdAt) : null,
      revisionRequestedAt: revisionOf(d),
      accepted: accepted?.accepted
        ? {
            versionNumber: accepted.number,
            at: new Date(accepted.accepted.at),
            merged: accepted.pullRequest?.mergedAt != null,
          }
        : null,
      openComments: d.comments.filter(isOpen).length,
    })
  }

  /** Hold the revision time before a change: it is worked out from the status the design has NOW. */
  function holdRevision(d: DesignDetail) {
    if (state.designRevisions[d.id] === undefined) {
      state.designRevisions[d.id] = revisionOf(d)?.toISOString() ?? null
    }
  }

  /** After a change: the derived fields of one design, and the status counts. */
  function settle(d: DesignDetail) {
    d.openComments = d.comments.filter(isOpen).length
    d.counts = { open: d.openComments, resolved: d.comments.length - d.openComments }
    d.newestVersion = d.versions.length === 0 ? null : Math.max(...d.versions.map((v) => v.number))
    d.status = statusOf(d)
    env.sync()
  }

  /** The fixtures the fake serves must be what hq returns: the shared schema, and no extra key. */
  function strict(record: boolean) {
    const fail = (message: string): never => env.fail(message, record)
    const ids = new Set<string>()
    const slugs = new Set<string>()
    for (const d of state.designs) {
      const name = `designs[${d.slug}]`
      const parsed = designDetailSchema.safeParse(d)
      if (!parsed.success) fail(`${name} is not what hq returns: ${parsed.error.message}`)
      else if (keySet(parsed.data) !== keySet(d)) fail(`${name} carries a key hq does not send`)
      if (ids.has(d.id)) fail(`designs holds ${d.id} twice`)
      ids.add(d.id)
      const unique = `${d.repo}/${d.slug}`
      if (slugs.has(unique)) fail(`designs holds ${unique} twice`)
      slugs.add(unique)
      if (!UUID.test(d.id)) fail(`${name}.id is not a uuid (hq's design ids are)`)
      if (!SLUG.test(d.slug) || !REPO.test(d.repo) || d.repo !== d.repo.toLowerCase()) {
        fail(`${name}: a slug is lower-case words and a repo is owner/name, lower-cased`)
      }
      if (d.path !== `design/${d.slug}.${d.extension}`) fail(`${name}.path is design/<slug>.<ext>`)
      const files = state.designFiles[d.id]
      d.versions.forEach((v, i) => {
        const at = `${name}.versions[${i}]`
        if (v.number !== i + 1) fail(`${at}: versions are numbered 1, 2, 3 in order`)
        if (!/^[0-9a-f]{40}$/.test(v.headSha)) fail(`${at}.headSha is 40 lower-case hex characters`)
        if (!v.branch.endsWith(`design-${d.slug}-v${v.number}`)) {
          fail(`${at}.branch is <prefix>design-<slug>-v<number>`)
        }
        const file = files?.[v.number]
        if (file === undefined) fail(`${at} has no entry in state.designFiles`)
        else if (
          v.hasContent !== (file !== null) ||
          v.sizeBytes !== (file === null ? 0 : bytesOf(file))
        ) {
          fail(`${at}: hasContent and sizeBytes are those of the stored file (0 without one)`)
        }
        if (v.moved !== (v.pullRequest?.headSha != null && v.pullRequest.headSha !== v.headSha)) {
          fail(`${at}.moved is the pull request head differing from the version's`)
        }
        if (v.pullRequest) {
          if (v.pullRequest.url !== `https://github.com/${d.repo}/pull/${v.pullRequest.number}`) {
            fail(`${at}.pullRequest.url is built from the repo and the number`)
          }
          if ((v.pullRequest.state === "merged") !== (v.pullRequest.mergedAt !== null)) {
            fail(`${at}.pullRequest: mergedAt is set exactly when it is merged`)
          }
        }
        if (v.accepted && !/^[0-9a-f]{40}$/.test(v.accepted.headSha)) {
          fail(`${at}.accepted.headSha is 40 hex characters`)
        }
      })
      d.comments.forEach((c, i) => {
        const at = `${name}.comments[${i}]`
        if (c.number !== i + 1) fail(`${at}: comments are numbered 1, 2, 3 in order`)
        if (!d.versions.some((v) => v.number === c.versionNumber)) fail(`${at} is on no version`)
        if (c.state !== stateOfComment(c, c.state === "resolved")) {
          fail(`${at}.state is not what its last reply makes it`)
        }
        if ((c.state === "resolved") === false && c.resolvedInVersion !== null) {
          fail(`${at}: only a resolved comment has a version it was resolved in`)
        }
        if (c.replies.some((r) => r.author === "person" && r.asksFounder)) {
          fail(`${at}: only an agent asks a founder`)
        }
      })
      const counts = {
        open: d.comments.filter(isOpen).length,
        resolved: d.comments.filter((c) => !isOpen(c)).length,
      }
      if (
        d.openComments !== counts.open ||
        d.counts.open !== counts.open ||
        d.counts.resolved !== counts.resolved
      ) {
        fail(`${name}: openComments and counts are those of the comments`)
      }
      if (d.newestVersion !== (d.versions.length === 0 ? null : d.versions.length)) {
        fail(`${name}.newestVersion is the newest version's number`)
      }
      const expected = statusOf(d)
      if (
        d.status.state !== expected.state ||
        d.status.label !== expected.label ||
        d.status.tone !== expected.tone
      ) {
        fail(`${name}.status is not what its facts derive: ${expected.label}`)
      }
      if (d.specSlug !== null && !state.specs.some((s) => s.slug === d.specSlug)) {
        fail(`${name}.specSlug names a spec not in state.specs`)
      }
    }
    for (const id of Object.keys(state.designFiles)) {
      if (!ids.has(id)) fail(`designFiles holds ${id}, a design state.designs does not`)
    }
  }

  /** A design by id, else by slug; a slug used in two repos is ambiguous and says so. */
  function resolve(ref: string): DesignDetail | Response {
    const byId = state.designs.find((d) => d.id === ref)
    if (byId) return byId
    const bySlug = state.designs.filter((d) => d.slug === ref)
    if (bySlug.length > 1) {
      return appError(409, "CONFLICT", "More than one design has this slug", "Use the design's id.")
    }
    return bySlug[0] ?? notFound("Design")
  }

  // ---- reads ---------------------------------------------------------------------------------
  function list(): Response {
    return json(200, {
      designs: state.designs.map((d) => ({
        id: d.id,
        slug: d.slug,
        name: d.name,
        path: d.path,
        status: d.status,
        openComments: d.openComments,
        newestVersion: d.newestVersion,
      })),
    })
  }

  function getOne(designRef: string): Response {
    const parsed = inputs.get.safeParse({ designRef })
    if (!parsed.success) return invalid(parsed.error)
    const found = resolve(parsed.data.designRef)
    return found instanceof Response ? found : json(200, found)
  }

  function getVersion(designRef: string, number: string): Response {
    const parsed = inputs.version.safeParse({ designRef, number })
    if (!parsed.success) return invalid(parsed.error)
    const found = resolve(parsed.data.designRef)
    if (found instanceof Response) return found
    const version = found.versions.find((v) => v.number === parsed.data.number)
    if (!version) return notFound("Version")
    return json(200, {
      ...version,
      contentType: CONTENT_TYPES[found.extension],
      content: state.designFiles[found.id]?.[version.number] ?? null,
    })
  }

  // ---- the founder's decisions -----------------------------------------------------------------
  function request(body: Record<string, unknown>): Response {
    const parsed = inputs.request.safeParse(body)
    if (!parsed.success) return invalid(parsed.error)
    const { name, slug, extension, brief, specSlug } = parsed.data
    if (!SLUG.test(slug))
      return bad(
        "slug must be lower-case words joined by hyphens",
        "For example onboarding-checklist.",
      )
    if (!REPO.test(parsed.data.repo)) return bad("repo must look like owner/name")
    const repo = parsed.data.repo.toLowerCase()
    if (specSlug !== undefined && !state.specs.some((s) => s.slug === specSlug))
      return notFound("Spec")
    if (state.designs.some((d) => d.slug === slug && d.repo === repo)) {
      return appError(
        409,
        "CONFLICT",
        "A design with this slug already exists in this repo",
        "Open the existing design, or pick another slug.",
      )
    }
    const design: DesignDetail = {
      id: uuid(),
      slug,
      name,
      path: `design/${slug}.${extension}`,
      status: { state: "drafting", label: "agent drafting v1", tone: "blue" },
      openComments: 0,
      newestVersion: null,
      repo,
      extension,
      brief: brief ?? null,
      specSlug: specSlug ?? null,
      versions: [],
      comments: [],
      counts: { open: 0, resolved: 0 },
    }
    state.designs.push(design)
    state.designFiles[design.id] = {}
    state.designRevisions[design.id] = null
    env.sync()
    return json(200, { designId: design.id })
  }

  function comment(body: Record<string, unknown>, designId: string): Response {
    const parsed = inputs.comment.safeParse({ ...body, designId })
    if (!parsed.success) return invalid(parsed.error)
    const input = parsed.data
    const notUuid =
      mustBeUuid("designId", input.designId) ??
      (input.replyToCommentId === undefined
        ? null
        : mustBeUuid("replyToCommentId", input.replyToCommentId))
    if (notUuid) return notUuid
    if (
      input.replyToCommentId !== undefined &&
      (input.anchor !== undefined || input.versionNumber !== undefined)
    ) {
      return bad("A reply takes no anchor and no version")
    }
    const design = state.designs.find((d) => d.id === input.designId.toLowerCase())
    if (!design) return notFound("Design")
    holdRevision(design)
    const at = env.clock()
    let reply: { commentId: string | null; number: number | null; replyId: string | null }
    if (input.replyToCommentId !== undefined) {
      const parent = design.comments.find((c) => c.id === input.replyToCommentId?.toLowerCase())
      if (!parent) return notFound("Comment")
      const last = parent.replies.at(-1)
      // hq keeps the replies of a thread in order: a reply is at least a millisecond after the last
      const when =
        last && Date.parse(last.createdAt) >= Date.parse(at)
          ? new Date(Date.parse(last.createdAt) + 1).toISOString()
          : at
      const replyId = uuid()
      parent.replies.push({
        id: replyId,
        body: input.body,
        author: "person",
        inVersion: null,
        asksFounder: false,
        createdAt: when,
      })
      parent.state = stateOfComment(parent, parent.state === "resolved")
      reply = { commentId: null, number: null, replyId }
    } else {
      const newest =
        design.versions.length === 0 ? null : Math.max(...design.versions.map((v) => v.number))
      const target = input.versionNumber ?? newest
      if (target === null) return bad("This design has no version to comment on yet")
      if (input.versionNumber !== undefined && !design.versions.some((v) => v.number === target)) {
        return notFound("Version")
      }
      const number = Math.max(0, ...design.comments.map((c) => c.number)) + 1
      const created: CommentView = {
        id: uuid(),
        number,
        versionNumber: target,
        anchor: input.anchor ?? null,
        body: input.body,
        author: "person",
        state: "open",
        resolvedInVersion: null,
        replies: [],
        createdAt: at,
      }
      design.comments.push(created)
      reply = { commentId: created.id, number, replyId: null }
    }
    // a person's comment or reply asks the agent for more
    state.designRevisions[design.id] = at
    settle(design)
    return json(200, reply)
  }

  function resolution(body: Record<string, unknown>, commentId: string): Response {
    const parsed = inputs.resolve.safeParse({ ...body, commentId })
    if (!parsed.success) return invalid(parsed.error)
    const notUuid = mustBeUuid("commentId", parsed.data.commentId)
    if (notUuid) return notUuid
    for (const design of state.designs) {
      const found = design.comments.find((c) => c.id === parsed.data.commentId.toLowerCase())
      if (!found) continue
      holdRevision(design)
      if (parsed.data.resolved && found.state !== "resolved") {
        found.resolvedInVersion = null
        found.state = "resolved"
      } else if (!parsed.data.resolved && found.state === "resolved") {
        found.resolvedInVersion = null
        found.state = stateOfComment(found, false)
      }
      settle(design)
      return json(200, { state: found.state })
    }
    return notFound("Comment")
  }

  function accept(body: Record<string, unknown>, designId: string): Response {
    const parsed = inputs.accept.safeParse({ ...body, designId })
    if (!parsed.success) return invalid(parsed.error)
    const input = parsed.data
    const notUuid = mustBeUuid("designId", input.designId)
    if (notUuid) return notUuid
    const sha = input.headSha.toLowerCase()
    const design = state.designs.find((d) => d.id === input.designId.toLowerCase())
    if (!design) return notFound("Design")
    const version = design.versions.find((v) => v.number === input.versionNumber)
    if (!version) return notFound("Version")
    if (version.headSha !== sha) {
      return appError(
        409,
        "CONFLICT",
        "The version changed since you looked",
        "Read the design again and accept the head it shows now.",
      )
    }
    if (version.pullRequest?.headSha != null && version.pullRequest.headSha !== version.headSha) {
      return appError(
        409,
        "CONFLICT",
        "The pull request moved since this version was recorded; ask the agent to record it again",
        "The files at the new head were not checked yet.",
      )
    }
    if (!version.pullRequest || version.pullRequest.state !== "open") {
      return appError(
        409,
        "CONFLICT",
        "No open pull request is recorded for this version",
        "Wait for the agent's pull request, then read the design again.",
      )
    }
    if (version.accepted) return appError(409, "CONFLICT", `v${version.number} is already accepted`)
    const other = design.versions.find(
      (v) => v.number !== version.number && v.accepted && v.pullRequest?.mergedAt == null,
    )
    if (other) {
      return appError(409, "CONFLICT", `Merge or close the pull request of v${other.number} first`)
    }
    holdRevision(design)
    // The note was validated by the input and is dropped: hq has no column for it.
    version.accepted = { by: state.user.id, at: env.clock(), headSha: sha }
    settle(design)
    return json(200, {
      status: "accepted",
      versionNumber: version.number,
      headSha: sha,
      pullRequestUrl: `https://github.com/${design.repo}/pull/${version.pullRequest.number}`,
    })
  }

  function match(method: string, path: string): DesignRoute | null {
    const id = "([^/]+)"
    const dec = (value: string | undefined) => decodeURIComponent(value ?? "")
    let m: RegExpExecArray | null
    if (method === "GET") {
      if (path === "/v1/designs") return { write: false, run: () => (strict(true), list()) }
      if ((m = new RegExp(`^/v1/designs/${id}$`).exec(path))) {
        const ref = dec(m[1])
        return { write: false, run: () => (strict(true), getOne(ref)) }
      }
      if ((m = new RegExp(`^/v1/designs/${id}/versions/${id}$`).exec(path))) {
        const [ref, number] = [dec(m[1]), dec(m[2])]
        return { write: false, run: () => (strict(true), getVersion(ref, number)) }
      }
      return null
    }
    if (method !== "POST") return null
    if (path === "/v1/designs")
      return { write: true, run: (_s, body) => (strict(true), request(body)) }
    if ((m = new RegExp(`^/v1/designs/${id}/comments$`).exec(path))) {
      const designId = dec(m[1])
      return { write: true, run: (_s, body) => (strict(true), comment(body, designId)) }
    }
    if ((m = new RegExp(`^/v1/designs/${id}/accept$`).exec(path))) {
      const designId = dec(m[1])
      return { write: true, run: (_s, body) => (strict(true), accept(body, designId)) }
    }
    if ((m = new RegExp(`^/v1/design-comments/${id}/resolution$`).exec(path))) {
      const commentId = dec(m[1])
      return { write: true, run: (_s, body) => (strict(true), resolution(body, commentId)) }
    }
    return null
  }

  return { match, strict }
}
