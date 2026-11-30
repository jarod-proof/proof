import { useQuery } from "@tanstack/react-query"
import { useState } from "react"

import { HqError } from "../api/errors"
import { hqKeys } from "../api/query-keys"
import type { SetupReply } from "../api/schemas"
import { ErrorBlock, LoadingBlock } from "../components/states"
import { attestKey, setupKey } from "../lib/readiness-view"
import { useHq } from "../lib/use-hq"
import { useOneWrite } from "../lib/use-one-write"
import { PROBE_KEY, ReadinessHeader, ReadinessPage } from "../pages/readiness-page"

function asHqError(error: unknown): HqError {
  return error instanceof HqError
    ? error
    : new HqError({ kind: "server", status: 0, message: "unexpected" })
}

/** A write's key in the one-write lock: the repo is part of it, so a refusal never follows a repo switch. */
const scoped = (repo: string, key: string) => `${repo}|${key}`
const unscope = (repo: string, key: string) =>
  key.startsWith(`${repo}|`) ? key.slice(repo.length + 1) : null

/**
 * The Readiness screen. It reads hq's readiness and hq's clock (the factory status, under the
 * sidebar's own key: ages and staleness are hq's, never the browser's), and sends a founder's three
 * writes only from a click: an attestation, a probe request, a setup request. Each goes through the
 * one-write lock (a synchronous ref closes the gap before React disables the buttons), once, never
 * retried, and the page reads hq again before the next one can start.
 */
export function Readiness() {
  const { client, queryClient } = useHq()
  const readiness = useQuery({
    queryKey: hqKeys.readiness(),
    queryFn: () => client.getReadiness(),
  })
  const status = useQuery({
    queryKey: hqKeys.factoryStatus(),
    queryFn: () => client.getFactoryStatus(),
  })
  const { pending, errors, notice, write } = useOneWrite({
    queryClient,
    // An attestation moves the unlocks and the effective levels; a setup makes a work item.
    invalidate: [hqKeys.readiness(), hqKeys.autonomy(), hqKeys.work(), hqKeys.factoryStatus()],
  })
  const [picked, setPicked] = useState<string | null>(null)
  // What each setup request answered, by repo and setup key: hq returns a brief only once.
  const [replies, setReplies] = useState<Record<string, SetupReply>>({})

  const repos = readiness.data?.repos
  const now = status.data?.now
  if (repos === undefined || now === undefined) {
    const failed = readiness.isError ? readiness : status.isError ? status : null
    return (
      <div className="flex min-w-0 flex-col gap-5">
        <ReadinessHeader />
        {failed ? (
          <ErrorBlock error={asHqError(failed.error)} onRetry={() => void failed.refetch()} />
        ) : (
          <LoadingBlock label="readiness" />
        )}
      </div>
    )
  }

  const active = repos.find((r) => r.repo === picked) ?? repos[0]
  const repo = active?.repo ?? ""
  // The page's own keys for this repo: another repo's pending write or refusal is not shown here.
  const mine = (key: string) => scoped(repo, key)
  const pageErrors: Record<string, string> = {}
  for (const [key, message] of Object.entries(errors)) {
    const own = unscope(repo, key)
    if (own !== null) pageErrors[own] = message
  }
  // A reply is shown while its request is on its way, and while hq still lists that very item as
  // the open request; once the item is stopped the gap offers its button again.
  const briefs: Record<string, SetupReply> = {}
  for (const setup of active?.setups ?? []) {
    const key = setupKey(setup.checkId, setup.journeyId)
    const reply = replies[mine(key)]
    if (reply && (setup.open?.itemId === reply.itemId || pending === mine(key))) {
      briefs[key] = reply
    }
  }

  return (
    <ReadinessPage
      repos={repos}
      activeRepo={repo}
      now={now}
      pending={pending}
      errors={pageErrors}
      briefs={briefs}
      notice={notice}
      onRepo={setPicked}
      onAttest={(checkId, note) =>
        void write(mine(attestKey(checkId)), async () => {
          const reply = await client.attestReadinessCheck({ repo, checkId, note })
          const name =
            active?.groups.flatMap((g) => g.checks).find((c) => c.id === checkId)?.name ?? checkId
          return `Saved your attestation of "${name}": it counts until ${reply.expiresAt.slice(0, 10)}.`
        })
      }
      onProbe={() =>
        void write(mine(PROBE_KEY), async () => {
          await client.requestReadinessProbe(repo)
          return `Asked hq to re-run the checks for ${repo}.`
        })
      }
      onSetup={({ checkId, journeyId }) =>
        void write(mine(setupKey(checkId, journeyId)), async () => {
          const reply = await client.requestReadinessSetup({
            repo,
            checkId,
            ...(journeyId === null ? {} : { journeyId }),
          })
          setReplies((current) => ({ ...current, [mine(setupKey(checkId, journeyId))]: reply }))
          return ""
        })
      }
    />
  )
}
