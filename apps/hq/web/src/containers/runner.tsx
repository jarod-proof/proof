import { type UseQueryResult, useQuery } from "@tanstack/react-query"
import { useEffect, useRef, useState } from "react"

import { DEFAULT_POLICY } from "../../../src/policy/defaults"
import { HqError, isUnreadablePolicy, unreadableVersion } from "../api/errors"
import { hqKeys } from "../api/query-keys"
import type {
  AutonomyPolicyView,
  FactoryStatus,
  Policy,
  PolicyChangeView,
  PolicyConfigView,
  ViolationView,
} from "../api/schemas"
import { PolicyRepair } from "../components/policy-repair"
import { ErrorBlock, LoadingBlock } from "../components/states"
import { draftProblems, parseRefusal, samePolicy } from "../lib/policy-draft"
import { useHq } from "../lib/use-hq"
import { useOneWrite } from "../lib/use-one-write"
import { RunnerHeader, RunnerPage } from "../pages/runner-page"
import { autonomyPolicyOptions, PauseSwitch } from "./pause"

/** How long an edit rests before hq is asked about it (a read: it writes nothing). */
export const VALIDATE_DELAY_MS = 400
/** The change log's page: the newest twenty versions. */
const LOG_LIMIT = 20
const SAVE = "policy-save"
const REPAIR = "policy-repair"

function asHqError(error: unknown): HqError {
  return error instanceof HqError
    ? error
    : new HqError({ kind: "server", status: 0, message: "unexpected" })
}

/** hq's stale-base refusal in hq's words, with the line that says what the founder should do. */
function changedSinceYouLooked(error: HqError): HqError {
  return new HqError({
    kind: "conflict",
    status: error.status,
    code: error.code,
    hint: error.hint,
    message: `This policy changed since you looked. hq said: ${error.message}. Nothing was saved. Reload to see the latest version, then make your change again.`,
  })
}

/** What one edit began from: the policy being edited and the saved version it started on. */
interface Draft {
  policy: PolicyConfigView
  /** The version the edit began on: what the save names as `baseVersion`, until Reload replaces the draft. */
  base: number
}

const unique = (violations: ViolationView[]): ViolationView[] => {
  const seen = new Set<string>()
  return violations.filter((v) => {
    const key = `${v.path}\u0000${v.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * The editor. A draft lives here and nowhere else: edits change the draft, hq is asked about it
 * after a quiet moment (a read), and a write happens only when a founder presses Save changes, once
 * (the one-write lock), applied to the cache at once and rolled back when hq refuses. Nothing here
 * can widen what hq allows: hq judges the whole policy again at the save, and the controls offer
 * only what the founders decided.
 */
function Editor({
  status,
  policy,
  autonomy,
  changes,
  carried,
}: {
  status: FactoryStatus
  policy: Policy
  autonomy: AutonomyPolicyView
  changes: UseQueryResult<{ changes: PolicyChangeView[] }>
  /** A word the repair left for the founder (it unmounted before it could say it); gone at the first edit. */
  carried: string | null
}) {
  const { client, queryClient } = useHq()
  const { pending, errors, notice, write } = useOneWrite({
    queryClient,
    invalidate: [hqKeys.autonomy(), hqKeys.factoryStatus()],
  })
  const [draft, setDraft] = useState<Draft | null>(null)
  const [conflict, setConflict] = useState(false)
  const [refused, setRefused] = useState<ViolationView[]>([])
  const [hidden, setHidden] = useState<string | null>(null)
  const [carriedShown, setCarriedShown] = useState(true)
  // One Save at a time, decided synchronously: a second click of the same tick is dropped, so it is
  // never answered with the lock's "Another change is in flight" beside the first one's success.
  const saving = useRef(false)
  const [verdict, setVerdict] = useState<{
    key: string
    violations: ViolationView[]
    failed: boolean
  } | null>(null)

  const saved = autonomy.policy
  const current = draft?.policy ?? saved
  const dirty = draft !== null && !samePolicy(draft.policy, saved)
  const local = dirty ? draftProblems(current) : []
  const key = dirty ? JSON.stringify(current) : ""
  const latest = useRef(key)
  latest.current = key

  // Ask hq about an edit after a quiet moment. Only a dirty draft with no problem the screen can
  // already name is sent; an older reply never replaces the verdict on a newer edit.
  useEffect(() => {
    if (!dirty || draft === null || local.length > 0) return
    const asked = key
    const policyAsked = draft.policy
    const timer = setTimeout(() => {
      client.validateAutonomyPolicy(policyAsked).then(
        (reply) => {
          if (latest.current === asked)
            setVerdict({ key: asked, violations: reply.violations, failed: false })
        },
        () => {
          if (latest.current === asked) setVerdict({ key: asked, violations: [], failed: true })
        },
      )
    }, VALIDATE_DELAY_MS)
    return () => clearTimeout(timer)
    // the draft is read through `key`, which changes exactly when the draft does
  }, [key])

  const answered = verdict?.key === key ? verdict : null
  const checking = dirty && local.length === 0 && answered === null
  const violations = unique([...local, ...(answered?.violations ?? []), ...refused])

  const shownError =
    errors[SAVE] !== undefined && errors[SAVE] !== hidden ? (errors[SAVE] ?? null) : null
  const forget = () => {
    setRefused([])
    setHidden(errors[SAVE] ?? null)
  }

  const onDraft = (next: PolicyConfigView) => {
    setCarriedShown(false)
    if (!conflict) forget()
    setDraft((previous) => ({ policy: next, base: previous?.base ?? autonomy.version }))
  }
  const onDiscard = () => {
    setDraft(null)
    setConflict(false)
    forget()
  }
  const onReload = () => {
    onDiscard()
    void queryClient.invalidateQueries({ queryKey: hqKeys.autonomy() })
  }

  const onSave = (note?: string) => {
    if (draft === null || saving.current) return
    saving.current = true
    setCarriedShown(false)
    const attempt = draft
    setHidden(null)
    setRefused([])
    let succeeded = false
    void write(SAVE, async () => {
      const cacheKey = hqKeys.autonomyPolicy()
      await queryClient.cancelQueries({ queryKey: cacheKey })
      const previous = queryClient.getQueryData<AutonomyPolicyView>(cacheKey)
      // Optimistic: the page says what a founder asked for until hq answers.
      if (previous) queryClient.setQueryData(cacheKey, { ...previous, policy: attempt.policy })
      try {
        const reply = await client.updateAutonomyPolicy({
          baseVersion: attempt.base,
          policy: attempt.policy,
          ...(note === undefined ? {} : { note }),
        })
        succeeded = true
        return `Saved as version ${reply.version}.`
      } catch (error) {
        // The rollback lands before the owner's lock re-reads hq, so the page never shows a value hq refused.
        queryClient.setQueryData(cacheKey, previous)
        if (error instanceof HqError && error.kind === "conflict") {
          setConflict(true)
          throw changedSinceYouLooked(error)
        }
        if (error instanceof HqError && error.kind === "bad-request") {
          setRefused(parseRefusal(error.hint).violations)
        }
        throw error
      }
    }).then(() => {
      saving.current = false
      if (succeeded) setDraft(null)
    })
  }

  return (
    <RunnerPage
      status={status}
      policy={policy}
      autonomy={autonomy}
      changes={changes.data?.changes ?? null}
      changesFailed={changes.isError}
      draft={current}
      onDraft={onDraft}
      violations={violations}
      dirty={dirty}
      checking={checking}
      checkFailed={answered?.failed === true}
      saving={pending === SAVE}
      saveError={shownError}
      conflict={conflict}
      notice={notice ?? (carriedShown ? carried : null)}
      onSave={onSave}
      onDiscard={onDiscard}
      onReload={onReload}
      pauseControl={<PauseSwitch />}
    />
  )
}

/**
 * The stored policy does not read. The one way back: a confirmed save of the defaults over the
 * unreadable version, naming it twice. Its own one-write lock; never sent on load, never retried.
 */
function Repair({
  error,
  onDone,
}: {
  error: HqError
  /** What to tell the founder once the editor is back (this panel is gone by then). */
  onDone(notice: string): void
}) {
  const { client, queryClient } = useHq()
  const version = unreadableVersion(error)
  const { pending, errors, write } = useOneWrite({
    queryClient,
    invalidate: [hqKeys.autonomy(), hqKeys.factoryStatus()],
  })
  const sending = useRef(false)
  return (
    <PolicyRepair
      message={error.message}
      version={version}
      pending={pending !== null}
      error={errors[REPAIR] ?? null}
      onRepair={() => {
        if (version === null || sending.current) return
        sending.current = true
        let told: string | null = null
        void write(REPAIR, async () => {
          try {
            await client.updateAutonomyPolicy({
              baseVersion: version,
              replaceUnreadable: version,
              policy: structuredClone(DEFAULT_POLICY),
            })
          } catch (failure) {
            if (failure instanceof HqError && failure.kind === "conflict") {
              const changed = changedSinceYouLooked(failure)
              told = changed.message
              throw changed
            }
            throw failure
          }
          told = `Repaired: version ${version + 1} replaced the unreadable version ${version}. Every setting is the default: review the policy.`
          return told
        }).then(() => {
          sending.current = false
          if (told !== null) onDone(told)
        })
      }}
    />
  )
}

/**
 * The Runner and policy screen. It reads the factory status (under the sidebar's own key), the
 * approval rules, the autonomy policy and its change log; it writes only a founder's Save changes
 * and the repair, and hosts the kill switch in its header in every state (the switch reads the
 * status, so an unreadable policy never hides it).
 */
export function Runner() {
  const { client } = useHq()
  const status = useQuery({
    queryKey: hqKeys.factoryStatus(),
    queryFn: () => client.getFactoryStatus(),
  })
  const policy = useQuery({ queryKey: hqKeys.policy(), queryFn: () => client.getPolicy() })
  const autonomy = useQuery(autonomyPolicyOptions(client))
  const changes = useQuery({
    queryKey: hqKeys.policyChanges(),
    queryFn: () => client.listPolicyChanges({ limit: LOG_LIMIT }),
  })
  const header = <RunnerHeader pauseControl={<PauseSwitch />} />
  // The repair's closing word travels here: the repair panel is gone when the editor opens.
  const [carried, setCarried] = useState<string | null>(null)

  // hq fails closed on a stored policy that does not read; this is checked before anything else, even
  // over data an earlier read left behind.
  if (isUnreadablePolicy(autonomy.error)) {
    return (
      <>
        {header}
        <Repair error={autonomy.error} onDone={setCarried} />
      </>
    )
  }
  // A refetch that failed keeps the data on screen; only a first failure is an error.
  if (status.data && policy.data && autonomy.data) {
    return (
      <Editor
        status={status.data}
        policy={policy.data}
        autonomy={autonomy.data}
        changes={changes}
        carried={carried}
      />
    )
  }

  const failed = status.isError
    ? status
    : policy.isError
      ? policy
      : autonomy.isError
        ? autonomy
        : null
  return (
    <>
      {header}
      {failed ? (
        <ErrorBlock error={asHqError(failed.error)} onRetry={() => void failed.refetch()} />
      ) : (
        <LoadingBlock label="runner and policy" />
      )}
    </>
  )
}
