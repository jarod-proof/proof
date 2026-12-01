import { useQuery } from "@tanstack/react-query"
import { Link, useRouter } from "@tanstack/react-router"
import { type ReactNode, useState } from "react"

import { PICKUP_MODE } from "../../../src/intent/constants"
import { HqError } from "../api/errors"
import { hqKeys } from "../api/query-keys"
import { EmptyState, ErrorBlock, LoadingBlock } from "../components/states"
import { useHq } from "../lib/use-hq"
import { useOneWrite } from "../lib/use-one-write"
import { IntentPage } from "../pages/intent-page"

const ITEMS = "items"
const REFINE = "refine"
const CREATE_GOAL = "create-goal"
const CREATE_SPEC = "create-spec"
const SET_VALUE = "set-value"

const asHqError = (error: unknown) =>
  error instanceof HqError
    ? error
    : new HqError({ kind: "server", status: 0, message: "unexpected" })

/**
 * The Intent screen. It reads hq's goals and one spec and renders them as they are. Every write is
 * a founder's click, sent once (the one-write lock), never retried, one at a time, and followed by a
 * read of the goals, the specs, the work board and the status.
 */
export function Intent({ specSlug }: { specSlug?: string }) {
  const { client, queryClient } = useHq()
  const router = useRouter()
  const { pending, errors, notice, write } = useOneWrite({
    queryClient,
    invalidate: [hqKeys.intent(), hqKeys.work(), hqKeys.factoryStatus()],
  })
  const [lastCreate, setLastCreate] = useState<string>(CREATE_GOAL)

  const goals = useQuery({ queryKey: hqKeys.goals(), queryFn: () => client.listGoals() })
  const status = useQuery({
    queryKey: hqKeys.factoryStatus(),
    queryFn: () => client.getFactoryStatus(),
  })
  // No slug: the newest spec of the first active goal (hq lists a goal's specs oldest first).
  const slug = specSlug ?? goals.data?.goals.find((g) => g.state === "active")?.specs.at(-1)?.slug
  const spec = useQuery({
    queryKey: hqKeys.spec(slug ?? ""),
    queryFn: () => client.getSpec(slug ?? ""),
    enabled: slug !== undefined,
  })

  if (goals.data === undefined) {
    return goals.isError ? (
      <ErrorBlock error={asHqError(goals.error)} onRetry={() => void goals.refetch()} />
    ) : (
      <LoadingBlock label="the goals" />
    )
  }

  let specNotice: ReactNode = null
  if (slug !== undefined && spec.data === undefined) {
    if (!spec.isError) specNotice = <LoadingBlock label="the spec" />
    else {
      const error = asHqError(spec.error)
      specNotice =
        error.kind === "not-found" ? (
          <section
            aria-label="Spec not found"
            className="flex flex-col items-start gap-2 rounded-card border border-border bg-muted p-4"
          >
            <EmptyState title="Spec not found" description="hq has no spec at that address." />
            <Link
              to="/intent"
              className="inline-flex min-h-touch items-center text-sm text-primary hover:underline"
            >
              Back to Intent
            </Link>
          </section>
        ) : (
          <ErrorBlock error={error} onRetry={() => void spec.refetch()} />
        )
    }
  }

  const current = spec.data
  const pickup = status.data?.intent?.pickup ?? PICKUP_MODE
  const creating = pending === CREATE_GOAL || pending === CREATE_SPEC

  return (
    <IntentPage
      goals={goals.data.goals}
      spec={current ?? null}
      specNotice={specNotice}
      pickup={pickup}
      notice={notice}
      creating={creating}
      createError={errors[lastCreate] ?? null}
      valueError={errors[SET_VALUE] ?? null}
      actions={{
        pending,
        error: errors[ITEMS] ?? errors[REFINE] ?? null,
        onCreateItems: () => {
          if (!current) return
          void write(ITEMS, async () => {
            const reply = await client.createItemsFromSpec(current.id)
            const n = reply.created.length
            return n === 0
              ? "Nothing new: every step already has its item."
              : `Created ${n} ${n === 1 ? "item" : "items"}. They wait in Triage.`
          })
        },
        onRefine: (instructions) => {
          if (!current) return
          void write(REFINE, async () => {
            await client.requestSpecRefinement({
              specId: current.id,
              ...(instructions === "" ? {} : { instructions }),
            })
            return "Asked the agent to refine the spec."
          })
        },
      }}
      onCreateGoal={(input) => {
        setLastCreate(CREATE_GOAL)
        void write(CREATE_GOAL, async () => {
          await client.createGoal(input)
          return `Created the goal ${input.name}.`
        })
      }}
      onCreateSpec={(goalId, input) => {
        setLastCreate(CREATE_SPEC)
        void write(CREATE_SPEC, async () => {
          const reply = await client.createSpec({ goalId, ...input })
          await router.navigate({ to: "/intent/$specSlug", params: { specSlug: reply.slug } })
          return `Created the spec ${input.title}. Nothing is created from it until you say so.`
        })
      }}
      onSetValue={(goalId, value) =>
        void write(SET_VALUE, async () => {
          await client.setGoalValue({ goalId, value })
          return "Saved the value."
        })
      }
    />
  )
}
