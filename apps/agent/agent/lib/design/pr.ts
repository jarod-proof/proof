import type { GitHubInboundContext, GitHubPullRequestEvent } from "eve/channels/github"
import type { RecordDesignPullRequestInput } from "../hq/client.js"
import { ownDesignPr } from "./ref.js"

/**
 * What a design branch's pull request event tells hq, and who may say it.
 *
 * @remarks
 * A pull request on `<prefix>design-<slug>-v<N>` reaches the design recorder alone (`onPullRequest`
 * in `lib/github/hooks.ts` decides that by the ref); this file decides whether it records, and
 * what. It records only for the factory's own design pull request, by `ownDesignPr` (the one trust
 * predicate, shared with `record_design_draft`): from this repository, on a design ref, by the App's
 * own login or a trusted person. Everything else is recorded by nobody.
 *
 * Phase 4's `readPrFacts` has no author, `author_association` or `user.type`, so the author fields
 * are read here from the same `pull_request` object. The pull request's url is never read from the
 * payload (hq builds its own links; the payload's `html_url` is outside text).
 */

/** What a pull request event says that the design recorder needs. */
export interface DesignPrFacts {
  /** The base repository (the webhook's repository), lower-cased. */
  repo: string
  number: number
  action: string
  merged: boolean
  /** What the pull request object says: `closed` for a merged or a closed one. */
  prState: "open" | "closed"
  headSha: string | null
  headRef: string
  /** The head repository, lower-cased; null when it is gone (a deleted fork). */
  headRepo: string | null
  /** The base repository, lower-cased: the webhook's repository, as Phase 4 reads it. */
  baseRepo: string
  authorLogin: string
  /** GitHub's `user.type`; "" when the payload has none. */
  authorType: string
  /** GitHub's `author_association`; "" when the payload has none. */
  authorAssociation: string
}

/** I22's `record_design_pull_request` input. */
export type DesignPullRequestInput = RecordDesignPullRequestInput

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const text = (value: unknown): string | null => (typeof value === "string" ? value : null)

/** GitHub's head sha: forty hex characters (hq's schema pins the same). */
const HEAD_SHA = /^[0-9a-f]{40}$/i

/**
 * Lifts the facts of a pull request event, or null without a head ref. The event's `raw` holds
 * the pull request under `pull_request` or as the object itself (as Phase 4 reads it). It never
 * throws, whatever the payload holds, and judges nothing: a missing author is an empty string,
 * which `ownDesignPr` refuses.
 */
export function readDesignPrFacts(
  ctx: GitHubInboundContext,
  pullRequest: GitHubPullRequestEvent,
): DesignPrFacts | null {
  const raw = record(pullRequest?.raw) ?? {}
  const pr = record(raw.pull_request) ?? raw
  const head = record(pr.head)
  const headRef = text(head?.ref)
  if (headRef === null || headRef === "") return null
  const user = record(pr.user)
  const base = (text(ctx.repository?.fullName) ?? "").toLowerCase()
  return {
    repo: base,
    number: pullRequest.pullRequestNumber,
    action: pullRequest.action,
    merged: pr.merged === true,
    prState: pr.state === "closed" ? "closed" : "open",
    headSha: (text(head?.sha) ?? text(pullRequest.headSha))?.toLowerCase() ?? null,
    headRef,
    headRepo: text(record(head?.repo)?.full_name)?.toLowerCase() ?? null,
    baseRepo: base,
    authorLogin: text(user?.login) ?? "",
    authorType: text(user?.type) ?? "",
    authorAssociation: text(pr.author_association) ?? "",
  }
}

/**
 * The `record_design_pull_request` input for a pull request event, or null.
 *
 * @remarks
 * Null unless `ownDesignPr` holds for `ctx` (`botLogin` is the App's own login, never a persona;
 * an empty one matches no bot). The state is `merged` or `closed` once the pull request is closed
 * (the action says so, or the object does: a label added to a closed pull request must not say
 * `open`), else `open`. The head goes along when GitHub gave a real one, so a push (`synchronize`)
 * moves what hq knows of the head and voids an acceptance; a `synchronize` with no usable head
 * records nothing, since it could not say what moved. The url is never part of it.
 */
export function designRecord(
  f: DesignPrFacts,
  ctx: { repo: string; prefix: string; botLogin: string },
): DesignPullRequestInput | null {
  if (!ownDesignPr(f, ctx)) return null
  if (!Number.isInteger(f.number) || f.number < 1) return null
  const headSha = f.headSha !== null && HEAD_SHA.test(f.headSha) ? f.headSha.toLowerCase() : null
  if (f.action === "synchronize" && headSha === null) return null
  const closed = f.action === "closed" || f.prState === "closed"
  return {
    branch: f.headRef,
    number: f.number,
    state: closed ? (f.merged ? "merged" : "closed") : "open",
    ...(headSha === null ? {} : { headSha }),
  }
}
