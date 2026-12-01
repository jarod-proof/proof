import { z } from "zod"
import { FACTORY_REPO } from "../constants.js"
import { fetchAppSlug } from "../github/app-token.js"
import { githubAppId, githubPrivateKey } from "../github/credentials.js"
import { type MintDependencies, mintScopedToken } from "../github/lease.js"
import type { PullFile } from "./ref.js"

/**
 * The agent's three reads of GitHub for a design, and the App's own login.
 *
 * @remarks
 * `record_design_draft` records a version only from what GitHub itself says about the pull request,
 * so these reads are the trust boundary: the head, the repositories, the author and the changed
 * files come from here and never from a model. The REST client makes GETs only (the method is a
 * literal below), on the factory repository only, with a token the caller supplies. The slot's
 * token is {@link designReadToken}: `repo-read` minted strict, so it is read-only on the factory
 * repository and `FACTORY_TOKEN_FALLBACK` can never widen it (there is no lease or sandbox here:
 * the runtime process makes these calls itself). Nothing here logs a token, and no error carries
 * one.
 */

/** A GitHub call that did not give a usable answer: the HTTP status, or 0 for none at all. */
export class DesignGitHubError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = "DesignGitHubError"
    this.status = status
  }
}

/** A pull request as GitHub reports it: everything `ownDesignPr` and the head check read. */
export interface DesignPull {
  /** `open` or `closed` (GitHub's `state`; a merged pull request is `closed`). */
  state: string
  headRef: string
  headSha: string
  /** `owner/name` of the head repository; null when it is gone (a deleted fork). */
  headRepo: string | null
  baseRepo: string
  authorLogin: string
  /** GitHub's `user.type`: `Bot` for an App, `User` for a person. */
  authorType: string
  authorAssociation: string
  changedFiles: number
}

export interface DesignGitHub {
  getPull(n: number): Promise<DesignPull>
  /** The pull request's first two changed files: one is all a design may have. */
  listPullFiles(n: number): Promise<PullFile[]>
  /** The file's text at `ref` (a commit sha); null when there is no such file there. */
  getFileText(path: string, ref: string): Promise<{ text: string; bytes: number } | null>
}

/** GET pulls/<n>: the keys read here; GitHub sends many more, ignored. */
const pullReply = z
  .object({
    state: z.string(),
    head: z
      .object({
        ref: z.string(),
        sha: z.string(),
        repo: z.object({ full_name: z.string() }).passthrough().nullable(),
      })
      .passthrough(),
    base: z.object({ repo: z.object({ full_name: z.string() }).passthrough() }).passthrough(),
    user: z.object({ login: z.string(), type: z.string() }).passthrough(),
    author_association: z.string(),
    changed_files: z.number().int(),
  })
  .passthrough()

/** GET pulls/<n>/files: filename, status and, for a rename, the previous name. */
const filesReply = z.array(
  z
    .object({
      filename: z.string(),
      status: z.string(),
      previous_filename: z.string().optional(),
    })
    .passthrough(),
)

/** GET contents/<path>?ref=<sha> for a file. */
const contentsReply = z
  .object({
    type: z.string(),
    size: z.number().int(),
    encoding: z.string().optional(),
    content: z.string().optional(),
  })
  .passthrough()

const REQUEST_TIMEOUT_MS = 15_000

/** Each segment of a path percent-encoded, slashes kept: a name cannot add a segment or a query. */
const encodePath = (path: string): string => path.split("/").map(encodeURIComponent).join("/")

/**
 * The token for the design reads: the `repo-read` scope, minted STRICT. Strict never takes a token
 * wider than the scope whatever `FACTORY_TOKEN_FALLBACK` says (`repository` would give every
 * permission the App holds on the factory repository, `installation` every repository the
 * installation covers), so a connector that cannot narrow fails the read instead of widening it.
 * A failure is a `NarrowTokenError`, which `restDesignGitHub` turns into an error naming no secret.
 */
export const designReadToken = (dependencies: MintDependencies = {}): Promise<string> =>
  mintScopedToken("repo-read", dependencies, { strict: true })

export interface RestDesignGitHubOptions {
  /** Injected in tests: a fake GitHub. Defaults to the global fetch at the time of the call. */
  fetch?: typeof fetch
  /** `owner/name`; the factory repository unless a test says otherwise. */
  repo?: string
}

/**
 * The real {@link DesignGitHub} over GitHub's REST API, for the factory repository only:
 * `GET /repos/{o}/{r}/pulls/{n}`, `.../pulls/{n}/files?per_page=2` and
 * `.../contents/{path}?ref=<sha>`. The token comes from `token()` once per client, on its first
 * read, and is remembered for the client's life (a draft is recorded in seconds). A failure to get
 * one rejects naming no secret.
 */
export function restDesignGitHub(
  token: () => Promise<string>,
  options: RestDesignGitHubOptions = {},
): DesignGitHub {
  const repo = options.repo ?? FACTORY_REPO
  let bearer: Promise<string> | undefined

  const get = async (path: string): Promise<unknown> => {
    let credential: string
    try {
      bearer ??= token()
      credential = await bearer
    } catch {
      bearer = undefined
      throw new DesignGitHubError("a GitHub token for reading the design could not be minted", 0)
    }
    let response: Response
    try {
      response = await (options.fetch ?? globalThis.fetch)(
        `https://api.github.com/repos/${repo}${path}`,
        {
          method: "GET",
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${credential}`,
            "user-agent": "factory-design-recorder",
            "x-github-api-version": "2022-11-28",
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      )
    } catch {
      throw new DesignGitHubError("GitHub could not be reached", 0)
    }
    if (response.status === 404) return null
    if (!response.ok) {
      throw new DesignGitHubError(`GitHub answered ${response.status}`, response.status)
    }
    try {
      return await response.json()
    } catch {
      throw new DesignGitHubError("GitHub's answer was not JSON", 0)
    }
  }

  const shaped = <T>(schema: z.ZodType<T>, body: unknown): T => {
    const parsed = schema.safeParse(body)
    if (!parsed.success) {
      throw new DesignGitHubError("GitHub's answer was not the shape asked for", 0)
    }
    return parsed.data
  }

  return {
    getPull: async (n) => {
      const body = await get(`/pulls/${n}`)
      if (body === null) throw new DesignGitHubError("GitHub answered 404", 404)
      const pull = shaped(pullReply, body)
      return {
        state: pull.state,
        headRef: pull.head.ref,
        headSha: pull.head.sha,
        headRepo: pull.head.repo?.full_name ?? null,
        baseRepo: pull.base.repo.full_name,
        authorLogin: pull.user.login,
        authorType: pull.user.type,
        authorAssociation: pull.author_association,
        changedFiles: pull.changed_files,
      }
    },
    listPullFiles: async (n) => {
      const body = await get(`/pulls/${n}/files?per_page=2`)
      if (body === null) throw new DesignGitHubError("GitHub answered 404", 404)
      return shaped(filesReply, body).map((file) => ({
        filename: file.filename,
        status: file.status,
        ...(file.previous_filename === undefined
          ? {}
          : { previous_filename: file.previous_filename }),
      }))
    },
    getFileText: async (path, ref) => {
      const body = await get(`/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`)
      if (body === null) return null
      // A directory is an array: not a file.
      if (Array.isArray(body)) return null
      const file = shaped(contentsReply, body)
      if (file.type !== "file") return null
      // Over a megabyte GitHub sends the size and no content: the caller knows it is too big.
      if (file.encoding !== "base64" || file.content === undefined || file.content === "") {
        return { text: "", bytes: file.size }
      }
      const bytes = Buffer.from(file.content, "base64")
      let text: string
      try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
      } catch {
        throw new DesignGitHubError("the design file is not UTF-8 text", 0)
      }
      return { text, bytes: bytes.length }
    },
  }
}

/** The design reads of the memory slot: the factory repository, with {@link designReadToken}. */
export const designGitHubFromEnv = (): DesignGitHub => restDesignGitHub(() => designReadToken())

/** What GitHub gives an App slug: lower-case letters, digits and hyphens, never upper case. */
const SLUG = /^[a-z0-9][a-z0-9-]*$/
const MAX_SLUG_LENGTH = 80

let cached: Promise<string> | undefined

/**
 * The App's own login, `<App slug>[bot]`: the author GitHub shows on a pull request the App opened.
 *
 * @remarks
 * The slug is the App's own, from `GET /app` under the App's JWT. It deliberately does NOT call
 * `resolveBotName()`: that function honours `FACTORY_BOT_NAME` and `GITHUB_APP_SLUG`, which are
 * mention names and may be a persona that is not the App's login, and a trust check must not be
 * satisfiable by a name someone configured. A success is kept for the life of the instance; a
 * failure rejects and is not kept, so the next call asks again and a wrong value is never cached.
 *
 * @throws When the App's credentials are not set, GitHub is unreachable or refuses, or the answer
 * carries no usable slug.
 */
export function appBotLogin(): Promise<string> {
  if (cached === undefined) {
    const asked = (async () => {
      const slug = await fetchAppSlug({ appId: githubAppId(), privateKeyPem: githubPrivateKey() })
      if (slug.length > MAX_SLUG_LENGTH || !SLUG.test(slug)) {
        throw new Error("GitHub's answer carries no usable GitHub App slug.")
      }
      return `${slug}[bot]`
    })()
    cached = asked
    asked.catch(() => {
      if (cached === asked) cached = undefined
    })
  }
  return cached
}

/** Forgets the cached login. For tests. */
export function resetBotLoginCache(): void {
  cached = undefined
}
