import { Button } from "@proof/ui/components/ui/button"
import { Input } from "@proof/ui/components/ui/input"
import { Label } from "@proof/ui/components/ui/label"
import { Textarea } from "@proof/ui/components/ui/textarea"
import { type FormEvent, useEffect, useId, useRef, useState } from "react"

import { METRIC_IDS, METRIC_LABELS, type MetricId } from "../../../src/metrics/constants"
import { GUARDRAIL_IDS, type GuardrailId } from "../../../src/policy/guardrails"
import { isWidening } from "../../../src/policy/widening"
import type {
  ExperimentDraftInput,
  PolicyConfigView,
  ReplayReport,
  ViolationView,
} from "../api/schemas"
import { writeMessage } from "../lib/use-one-write"
import { SELECT_CLASS } from "./new-goal-form"
import { ConfirmInline } from "./confirm-inline"
import { WIDENING_NOTE } from "./experiment-card"
import { ReplayPanel } from "./replay-panel"

const TITLE_MAX = 120
const HYPOTHESIS_MAX = 500
const WINDOW_MAX = { items: 100, days: 30 } as const
const DEFAULT_PRIMARY: MetricId = "touchesPerItem"

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

function readLeaf(config: unknown, path: string): unknown {
  let at: unknown = config
  for (const key of path.split(".")) {
    if (!isObject(at) || !Object.hasOwn(at, key)) return undefined
    at = at[key]
  }
  return at
}

function withLeaf(config: PolicyConfigView, path: string, value: unknown): PolicyConfigView {
  const next = structuredClone(config) as unknown
  const keys = path.split(".")
  const last = keys.pop() as string
  let at = next
  for (const key of keys) at = isObject(at) ? at[key] : undefined
  if (isObject(at)) at[last] = value
  return next as PolicyConfigView
}

/** The typed value, or why it is not one; a setting that holds a number takes a whole number. */
function parseValue(
  text: string,
  current: unknown,
): { value: number | string } | { problem: string } {
  const typed = text.trim()
  if (typeof current === "number") {
    const n = typed === "" ? Number.NaN : Number(typed)
    return Number.isInteger(n) ? { value: n } : { problem: "The new value must be a whole number." }
  }
  return typed === "" ? { problem: "Give the new value." } : { value: typed }
}

const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v))

/**
 * The form that starts an experiment: one setting, its new value, what to measure, what must hold
 * and how long to watch. It refuses what hq would refuse before asking, then sends the resulting
 * policy to hq's own check (a read) and only then the one POST. A change that widens what agents
 * may do asks twice. Nothing is saved from here but through `onCreate`.
 */
export function NewExperimentForm({
  policy,
  experimentPaths,
  onCreate,
  onReplay,
  onValidate,
  onCreated,
  onFreshPolicy,
  replayRequest,
}: {
  /** The saved policy: where the draft starts and what the check is made against. */
  policy: PolicyConfigView
  /** The settings something enforces; the only ones offered. */
  experimentPaths: string[]
  /** One POST. Resolves `true` when the experiment was created. */
  onCreate(input: ExperimentDraftInput): Promise<boolean | undefined | void>
  onReplay(changes: { path: string; after: unknown }[]): Promise<ReplayReport>
  /** hq's own check of a whole policy (a read). */
  onValidate(policy: PolicyConfigView): Promise<{ ok: boolean; violations: ViolationView[] }>
  onCreated?(): void
  /**
   * The policy as it is now (a read), asked when a draft is sent: whether a change widens depends on
   * the value it replaces, and the one this form was given may be old. Unset, `policy` is used.
   */
  onFreshPolicy?(): Promise<PolicyConfigView>
  /** Each increase asks for a replay of the draft (the page's Replay past incidents). */
  replayRequest?: number
}) {
  const id = useId()
  const [title, setTitle] = useState("")
  const [hypothesis, setHypothesis] = useState("")
  const [path, setPath] = useState("")
  const [valueText, setValueText] = useState("")
  const [primary, setPrimary] = useState<MetricId>(DEFAULT_PRIMARY)
  const [guards, setGuards] = useState<GuardrailId[]>([])
  const [windowKind, setWindowKind] = useState<"items" | "days">("items")
  const [windowSize, setWindowSize] = useState("15")
  const [reasons, setReasons] = useState<string[]>([])
  const [report, setReport] = useState<ReplayReport | null>(null)
  const [busy, setBusy] = useState(false)
  // Decided synchronously: a second click of the same tick is dropped, never answered.
  const sending = useRef(false)
  const replaying = useRef(false)
  // The policy as of the last send: what the confirmation is judged against once it is known.
  const [fresh, setFresh] = useState<PolicyConfigView | null>(null)

  const current = path === "" ? undefined : readLeaf(fresh ?? policy, path)
  const known = experimentPaths.includes(path)
  const parsed = known ? parseValue(valueText, readLeaf(fresh ?? policy, path)) : null
  const after = parsed && "value" in parsed ? parsed.value : undefined

  /** Whether the typed change widens what agents may do, against `basis`. */
  const widensOn = (basis: PolicyConfigView): boolean =>
    after !== undefined &&
    after !== readLeaf(basis, path) &&
    isWidening([{ path, before: readLeaf(basis, path), after }])
  const widens = widensOn(fresh ?? policy)

  /** Why the setting and its value cannot be tried, in words. */
  function changeProblems(basis: PolicyConfigView = fresh ?? policy): string[] {
    if (!known) return ["Choose a setting an experiment may change."]
    const typed = parseValue(valueText, readLeaf(basis, path))
    if ("problem" in typed) return [typed.problem]
    if (typed.value === readLeaf(basis, path)) {
      return [`${path} is already ${show(readLeaf(basis, path))}.`]
    }
    return []
  }

  function problems(basis: PolicyConfigView): string[] {
    const found: string[] = []
    const cleanTitle = title.trim()
    if (cleanTitle === "") found.push("Give the experiment a title.")
    else if (cleanTitle.length > TITLE_MAX) {
      found.push(`The title is at most ${TITLE_MAX} characters (it is ${cleanTitle.length}).`)
    }
    const cleanHypothesis = hypothesis.trim()
    if (cleanHypothesis === "") found.push("Say what you expect: the hypothesis is required.")
    else if (cleanHypothesis.length > HYPOTHESIS_MAX) {
      found.push(
        `The hypothesis is at most ${HYPOTHESIS_MAX} characters (it is ${cleanHypothesis.length}).`,
      )
    }
    found.push(...changeProblems(basis))
    if (guards.length === 0) found.push("Choose at least one guardrail.")
    const size = Number(windowSize.trim())
    if (windowSize.trim() === "" || !Number.isInteger(size) || size < 1) {
      found.push("The window needs a whole number of items or days, at least 1.")
    } else if (size > WINDOW_MAX[windowKind]) {
      found.push(`A window is at most ${WINDOW_MAX[windowKind]} ${windowKind}.`)
    }
    return found
  }

  async function submit(confirmed: boolean) {
    if (sending.current) return
    sending.current = true
    setBusy(true)
    try {
      const early = problems(fresh ?? policy)
      if (early.length > 0) return setReasons(early)
      setReasons([])
      // The policy as it is now, before anything is judged against it.
      let basis = policy
      if (onFreshPolicy) {
        try {
          basis = await onFreshPolicy()
        } catch {
          return setReasons(["Could not read the policy from hq. Nothing was sent."])
        }
        setFresh(basis)
      }
      const found = problems(basis)
      if (found.length > 0) return setReasons(found)
      if (widensOn(basis) && !confirmed) {
        // Not a widening when it was typed (or when the form was opened): ask first.
        return setReasons(["The policy as it is now makes this change widen what agents may do."])
      }
      let verdict: { ok: boolean; violations: ViolationView[] }
      try {
        verdict = await onValidate(withLeaf(basis, path, after))
      } catch {
        return setReasons(["Could not check the policy with hq. Nothing was sent."])
      }
      if (!verdict.ok || verdict.violations.length > 0) {
        return setReasons(
          verdict.violations.length > 0
            ? verdict.violations.map((v) => `${v.path}: ${v.message}`)
            : ["hq refused this policy. Nothing was sent."],
        )
      }
      const created = await onCreate({
        title: title.trim(),
        hypothesis: hypothesis.trim(),
        changes: [{ path, after: after as number | string }],
        primaryMetric: primary,
        guardrails: guards.map((g) => ({ id: g })),
        window: { kind: windowKind, n: Number(windowSize.trim()) },
      })
      if (created === true) onCreated?.()
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  function runReplay() {
    if (replaying.current) return
    const found = changeProblems()
    if (found.length > 0) return setReasons(found)
    setReasons([])
    replaying.current = true
    onReplay([{ path, after }]).then(
      (next) => {
        replaying.current = false
        setReport(next)
      },
      (error: unknown) => {
        replaying.current = false
        setReasons([writeMessage(error)])
      },
    )
  }

  const seen = useRef<number | undefined>(undefined)
  // One replay per request, whatever else changes: only the request is a dependency.
  useEffect(() => {
    if (replayRequest === undefined || replayRequest === seen.current) return
    seen.current = replayRequest
    // Only a draft can be replayed: with no setting chosen the form just opens.
    if (replayRequest > 0 && known) runReplay()
  }, [replayRequest])

  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    void submit(false)
  }
  const disabled = busy || experimentPaths.length === 0

  return (
    <form
      aria-label="New experiment"
      onSubmit={onSubmit}
      noValidate
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-muted p-3.5"
    >
      {experimentPaths.length === 0 ? (
        <p className="m-0 text-xs text-muted-foreground">
          Nothing is enforced yet, so no setting can be tried as an experiment.
        </p>
      ) : null}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-title`}>Title</Label>
        <Input
          id={`${id}-title`}
          className="min-h-touch"
          value={title}
          disabled={disabled}
          onChange={(event) => setTitle(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-hypothesis`}>Hypothesis</Label>
        <Textarea
          id={`${id}-hypothesis`}
          className="min-h-touch"
          value={hypothesis}
          disabled={disabled}
          onChange={(event) => setHypothesis(event.target.value)}
        />
        <span className="font-mono text-xs text-faint">{`${hypothesis.trim().length} of ${HYPOTHESIS_MAX}`}</span>
      </div>
      <div className="flex flex-wrap gap-3">
        <div className="flex min-w-0 flex-[2_1_200px] flex-col gap-1.5">
          <Label htmlFor={`${id}-path`}>Setting</Label>
          <select
            id={`${id}-path`}
            className={SELECT_CLASS}
            value={path}
            disabled={disabled}
            onChange={(event) => {
              setPath(event.target.value)
              setValueText("")
            }}
          >
            <option value="">Choose a setting</option>
            {experimentPaths.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </div>
        <div className="flex min-w-0 flex-[1_1_120px] flex-col gap-1.5">
          <Label htmlFor={`${id}-value`}>New value</Label>
          <Input
            id={`${id}-value`}
            className="min-h-touch"
            inputMode={typeof current === "number" ? "numeric" : "text"}
            value={valueText}
            disabled={disabled}
            onChange={(event) => setValueText(event.target.value)}
          />
          {known ? (
            <span className="font-mono text-xs text-faint wrap-anywhere">{`Now: ${show(current)}`}</span>
          ) : null}
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-primary`}>Measure</Label>
        <select
          id={`${id}-primary`}
          className={SELECT_CLASS}
          value={primary}
          disabled={disabled}
          onChange={(event) => setPrimary(event.target.value as MetricId)}
        >
          {METRIC_IDS.map((m) => (
            <option key={m} value={m}>
              {METRIC_LABELS[m]}
            </option>
          ))}
        </select>
      </div>
      <fieldset className="m-0 flex min-w-0 flex-col gap-1 border-0 p-0">
        <legend className="mb-1 p-0 text-sm font-medium text-foreground">Guardrails</legend>
        {GUARDRAIL_IDS.map((g) => (
          <label key={g} className="flex min-h-touch items-center gap-2 text-sm text-soft">
            <input
              type="checkbox"
              className="size-5"
              checked={guards.includes(g)}
              disabled={disabled}
              onChange={(event) =>
                setGuards((now) =>
                  event.target.checked ? [...now, g] : now.filter((x) => x !== g),
                )
              }
            />
            {METRIC_LABELS[g]}
          </label>
        ))}
      </fieldset>
      <div className="flex flex-wrap gap-3">
        <div className="flex min-w-0 flex-[1_1_120px] flex-col gap-1.5">
          <Label htmlFor={`${id}-window`}>Window</Label>
          <select
            id={`${id}-window`}
            className={SELECT_CLASS}
            value={windowKind}
            disabled={disabled}
            onChange={(event) => setWindowKind(event.target.value as "items" | "days")}
          >
            <option value="items">Items</option>
            <option value="days">Days</option>
          </select>
        </div>
        <div className="flex min-w-0 flex-[1_1_120px] flex-col gap-1.5">
          <Label htmlFor={`${id}-size`}>Window size</Label>
          <Input
            id={`${id}-size`}
            className="min-h-touch"
            inputMode="numeric"
            value={windowSize}
            disabled={disabled}
            onChange={(event) => setWindowSize(event.target.value)}
          />
        </div>
      </div>
      {reasons.length > 0 ? (
        <div role="alert" className="text-xs text-destructive">
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {reasons.map((reason) => (
              <li key={reason} className="wrap-anywhere">
                {reason}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {report ? <ReplayPanel report={report} /> : null}
      <div className="flex flex-wrap gap-2">
        {widens ? (
          <ConfirmInline
            label="Create experiment"
            confirmLabel="Create widening experiment"
            pending={busy}
            onConfirm={() => void submit(true)}
          >
            {WIDENING_NOTE}
          </ConfirmInline>
        ) : (
          <Button type="submit" className="min-h-touch px-4" disabled={disabled}>
            Create experiment
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          className="min-h-touch border-input px-4"
          disabled={disabled}
          onClick={runReplay}
        >
          Replay this draft
        </Button>
      </div>
    </form>
  )
}
