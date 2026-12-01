/**
 * A fake GitHub REST API for the design tests, as strict as the three reads the agent makes: it
 * answers only `GET /repos/<factory repo>/pulls/<n>`, `.../pulls/<n>/files?per_page=2` and
 * `.../contents/<path>?ref=<sha>` for a pull request and a file it holds, with the shapes (and the
 * extra fields) GitHub sends, and refuses anything else: a write, a path of another repository, a
 * missing or wrong credential, a missing Accept or API version, a contents read at a ref that
 * holds no such file. Every request is recorded, so a test can say "GitHub was never called" and
 * "nothing but GETs were sent".
 */

export const FAKE_TOKEN = "ghs_FAKEDESIGNREADTOKEN0123456789abcdef" // gitleaks:allow
export const FACTORY = "acme/widgets"

export interface FakeFile {
  filename: string
  status: string
  previous_filename?: string
}

export interface FakePull {
  number: number
  state: "open" | "closed"
  headRef: string
  headSha: string
  /** `owner/name` of the head repository; null when the fork was deleted (GitHub sends null). */
  headRepo: string | null
  baseRepo: string
  authorLogin: string
  authorType: "User" | "Bot"
  authorAssociation: string
  files: FakeFile[]
  /** What `changed_files` says; defaults to the number of files. */
  changedFiles?: number
}

export interface SeenRequest {
  method: string
  path: string
  query: string
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

/** GitHub wraps base64 contents at 60 characters, one `\n` after each line. */
const wrap = (b64: string) => `${b64.match(/.{1,60}/g)?.join("\n") ?? ""}\n`

export function createFakeGitHub(factory = FACTORY) {
  const pulls = new Map<number, FakePull>()
  // `<path>@<sha>` -> the file's bytes
  const files = new Map<string, Buffer>()
  const requests: SeenRequest[] = []
  const pullReads = new Map<number, number>()
  const state = {
    /** Runs just before the `count`-th read of pull request `n` is answered: lets a test push. */
    onPullRead: undefined as undefined | ((n: number, count: number, pull: FakePull) => void),
  }

  const fetchFake: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? "GET"
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    requests.push({ method, path: url.pathname, query: url.search })
    if (url.origin !== "https://api.github.com") return json(404, { message: "Not Found" })
    if (headers.authorization !== `Bearer ${FAKE_TOKEN}`) {
      return json(401, { message: "Bad credentials" })
    }
    if (headers.accept !== "application/vnd.github+json") {
      return json(415, { message: "Unsupported Accept" })
    }
    if (headers["x-github-api-version"] !== "2022-11-28") {
      return json(400, { message: "Unsupported API version" })
    }
    if (method !== "GET") return json(404, { message: "Not Found" })

    const prefix = `/repos/${factory}/`
    if (!url.pathname.startsWith(prefix)) return json(404, { message: "Not Found" })
    const rest = url.pathname.slice(prefix.length)

    const pullMatch = /^pulls\/(\d+)(\/files)?$/.exec(rest)
    if (pullMatch) {
      const n = Number(pullMatch[1])
      const pull = pulls.get(n)
      if (!pull) return json(404, { message: "Not Found" })
      if (pullMatch[2] === undefined) {
        const count = (pullReads.get(n) ?? 0) + 1
        pullReads.set(n, count)
        state.onPullRead?.(n, count, pull)
        return json(200, {
          url: `https://api.github.com/repos/${factory}/pulls/${n}`,
          number: n,
          state: pull.state,
          title: "A design",
          user: { login: pull.authorLogin, type: pull.authorType, id: 1 },
          author_association: pull.authorAssociation,
          head: {
            label: "x:y",
            ref: pull.headRef,
            sha: pull.headSha,
            repo: pull.headRepo === null ? null : { full_name: pull.headRepo, id: 2 },
          },
          base: { ref: "main", sha: "0".repeat(40), repo: { full_name: pull.baseRepo, id: 3 } },
          merged: false,
          changed_files: pull.changedFiles ?? pull.files.length,
          additions: 1,
          deletions: 0,
        })
      }
      // `?per_page=2` is how many the agent asks for: more than one file is all it needs to know.
      if (url.searchParams.get("per_page") !== "2") {
        return json(400, { message: "The agent asks for two files at most" })
      }
      return json(
        200,
        pull.files.slice(0, 2).map((f) => ({
          sha: "1".repeat(40),
          additions: 1,
          deletions: 0,
          changes: 1,
          ...f,
        })),
      )
    }

    const contents = /^contents\/(.+)$/.exec(rest)
    if (contents?.[1] !== undefined) {
      const path = contents[1].split("/").map(decodeURIComponent).join("/")
      const ref = url.searchParams.get("ref")
      const bytes = ref === null ? undefined : files.get(`${path}@${ref}`)
      if (!bytes) return json(404, { message: "Not Found" })
      const base = { type: "file", name: path.split("/").pop(), path, size: bytes.length }
      // Over a megabyte the contents API sends the file with no content, encoding none.
      if (bytes.length > 1_000_000) return json(200, { ...base, encoding: "none", content: "" })
      return json(200, { ...base, encoding: "base64", content: wrap(bytes.toString("base64")) })
    }
    return json(404, { message: "Not Found" })
  }

  return {
    fetch: fetchFake,
    requests,
    pulls,
    state,
    /** A design pull request as the App opens one, from this repository, for slug `slug`. */
    addPull(n: number, slug: string, version: number, overrides: Partial<FakePull> = {}): FakePull {
      const pull: FakePull = {
        number: n,
        state: "open",
        headRef: `agent/design-${slug}-v${version}`,
        headSha: "a".repeat(40),
        headRepo: factory,
        baseRepo: factory,
        authorLogin: "acme-factory[bot]",
        authorType: "Bot",
        // Live (P11, a bot-authored PR): GitHub sends CONTRIBUTOR for a bot with a history in the
        // repository, not NONE. No trust check may key on a bot's association: it keys on the login.
        authorAssociation: "CONTRIBUTOR",
        files: [{ filename: `design/${slug}.svg`, status: "added" }],
        ...overrides,
      }
      pulls.set(n, pull)
      return pull
    },
    /** The file `path` as it reads at `sha`. */
    putFile(path: string, sha: string, text: string | Buffer) {
      files.set(`${path}@${sha}`, Buffer.from(text))
    },
    /** The pull request moves to a new head (a push); its file at the new head is `text`. */
    push(n: number, sha: string, path: string, text: string | Buffer) {
      const pull = pulls.get(n)
      if (!pull) throw new Error(`no pull request ${n}`)
      pull.headSha = sha
      files.set(`${path}@${sha}`, Buffer.from(text))
    },
  }
}

export type FakeGitHub = ReturnType<typeof createFakeGitHub>
