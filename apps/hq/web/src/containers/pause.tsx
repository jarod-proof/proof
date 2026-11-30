import { useQuery } from "@tanstack/react-query"

import type { HqClient } from "../api/client"
import { hqKeys } from "../api/query-keys"
import { AutopilotPill } from "../components/autopilot-pill"
import { PauseControl } from "../components/pause-control"
import { useHq } from "../lib/use-hq"
import { useOneWrite } from "../lib/use-one-write"

const KEY = "pause"

/** How long the autonomy policy is fresh: the header and the screen under it share one read, not two. */
const AUTONOMY_FRESH_MS = 5_000

/** The one definition of the autonomy-policy read, so every screen that shows it asks the same way. */
export function autonomyPolicyOptions(client: HqClient) {
  return {
    queryKey: hqKeys.autonomyPolicy(),
    queryFn: () => client.getAutonomyPolicy(),
    staleTime: AUTONOMY_FRESH_MS,
  }
}

/** The two reads the header's autonomy parts share: the policy (hq's autopilot and pause detail) and the status. */
function useAutonomyReads() {
  const { client } = useHq()
  const policy = useQuery(autonomyPolicyOptions(client))
  const status = useQuery({
    queryKey: hqKeys.factoryStatus(),
    queryFn: () => client.getFactoryStatus(),
    staleTime: AUTONOMY_FRESH_MS,
  })
  return { policy, status }
}

/** hq's word on the kill switch: the status first (it needs no readable policy), else the policy's. */
function pausedOf(reads: ReturnType<typeof useAutonomyReads>): boolean | undefined {
  return reads.status.data?.autonomy.paused ?? reads.policy.data?.pause.paused
}

/**
 * The autopilot pill of the Work header. `Autopilot on` only when `get_autonomy_policy` says on; with
 * no answer it says "not reported", never on. Reads only.
 */
export function AutopilotBadge() {
  const reads = useAutonomyReads()
  return (
    <AutopilotPill
      autopilot={reads.policy.data?.autopilot ?? null}
      paused={pausedOf(reads) === true}
    />
  )
}

/**
 * `Pause all agents` and `Resume agents`: the kill switch. Its own one-write lock, so a write that
 * hangs elsewhere on the board can never block it. It reads, shows hq's state, and writes only from a
 * click: once, never retried, never on load, focus or a re-read. The state it shows is the status's
 * (so it works while the stored policy is unreadable); who and when come from the policy when it reads.
 */
export function PauseSwitch() {
  const { client, queryClient } = useHq()
  const reads = useAutonomyReads()
  const { pending, errors, write } = useOneWrite({
    queryClient,
    invalidate: [hqKeys.autonomy(), hqKeys.factoryStatus()],
  })
  const paused = pausedOf(reads)
  // Nothing is guessed: until hq has said, there is no button to press.
  if (paused === undefined) return null
  const detail = reads.policy.data?.pause.paused === paused ? reads.policy.data.pause : null
  return (
    <PauseControl
      paused={paused}
      since={detail?.since ?? null}
      now={reads.status.data?.now ?? null}
      note={detail?.note ?? null}
      pending={pending !== null}
      error={errors[KEY] ?? null}
      onPause={(note) =>
        void write(KEY, async () => {
          await client.pauseAgents(note)
          return "Agents are paused."
        })
      }
      onResume={() =>
        void write(KEY, async () => {
          await client.resumeAgents()
          return "Agents may start work again."
        })
      }
    />
  )
}
