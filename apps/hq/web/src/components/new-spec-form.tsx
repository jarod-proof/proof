import { Button } from "@proof/ui/components/ui/button"
import { Input } from "@proof/ui/components/ui/input"
import { Label } from "@proof/ui/components/ui/label"
import { Textarea } from "@proof/ui/components/ui/textarea"
import { type FormEvent, useId, useState } from "react"

import {
  CHECK_METHODS,
  RISK_TIER_LABELS,
  RISK_TIERS,
  STEP_ROLES,
  type CheckMethod,
  type RiskTier,
  type StepRole,
} from "../../../src/intent/constants"
import { type SpecFields, specFieldsSchema } from "../../../src/intent/spec-body"
import { BUSY_MESSAGE } from "../lib/use-one-write"
import { SELECT_CLASS } from "./new-goal-form"

export interface CreateSpecInput {
  slug: string
  title: string
  repo: string
  fields: SpecFields
}

const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/
const SLUG_MAX = 80
const KEY_MAX = 40

/** Lower-case words joined by hyphens: the spec's slug (and a check's or step's key) from its text. */
export function slugOf(text: string, max = SLUG_MAX): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, max)
    .replace(/-+$/, "")
}

/** A key unique among `used`, from the line's text (or `fallback` when it has no letters). */
function keyOf(text: string, used: Set<string>, fallback: string): string {
  const base = slugOf(text, KEY_MAX) || fallback
  let key = base
  for (let n = 2; used.has(key); n += 1) {
    const suffix = `-${n}`
    key = `${base.slice(0, KEY_MAX - suffix.length)}${suffix}`
  }
  used.add(key)
  return key
}

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
const parts = (line: string) => line.split("|").map((part) => part.trim())

const isMethod = (value: string | undefined): value is CheckMethod =>
  CHECK_METHODS.some((m) => m === value)
const isRole = (value: string | undefined): value is StepRole => STEP_ROLES.some((r) => r === value)

export function NewSpecForm({
  goalName,
  defaultRepo,
  creating,
  blocked,
  error,
  onCreate,
  onCancel,
}: {
  goalName?: string
  defaultRepo: string
  creating: boolean
  blocked: boolean
  error: string | null
  onCreate(input: CreateSpecInput): void
  onCancel(): void
}) {
  const id = useId()
  const [title, setTitle] = useState("")
  const [repo, setRepo] = useState(defaultRepo)
  const [outcome, setOutcome] = useState("")
  const [tier, setTier] = useState<RiskTier>(RISK_TIERS[0])
  const [note, setNote] = useState("")
  const [checks, setChecks] = useState("")
  const [scope, setScope] = useState("")
  const [steps, setSteps] = useState("")
  const [problem, setProblem] = useState<string | null>(null)
  const disabled = creating || blocked

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (disabled) return
    const cleanTitle = title.trim()
    const slug = slugOf(cleanTitle)
    if (slug === "") return setProblem("Give the spec a title with letters or digits.")
    const cleanRepo = repo.trim()
    if (!REPO_PATTERN.test(cleanRepo)) {
      return setProblem("The repo must be owner/name, for example acme/web.")
    }
    const cleanOutcome = outcome.trim()
    if (cleanOutcome === "") return setProblem("Say the outcome.")
    const cleanNote = note.trim()
    if (cleanNote === "") return setProblem("Give a risk note: one line on why this tier.")

    const checkKeys = new Set<string>()
    const checkRows: SpecFields["checks"] = []
    for (const line of lines(checks)) {
      const [text = "", method, detail] = parts(line)
      if (!isMethod(method)) {
        return setProblem(
          `Each check needs a method after a |: ${CHECK_METHODS.join(", ")}. See "${text}".`,
        )
      }
      checkRows.push({
        key: keyOf(text, checkKeys, `check-${checkRows.length + 1}`),
        text,
        method,
        ...(detail ? { detail } : {}),
      })
    }
    if (checkRows.length === 0) return setProblem("Add at least one acceptance check.")

    const stepKeys = new Set<string>()
    const stepRows: SpecFields["steps"] = []
    for (const line of lines(steps)) {
      const [text = "", role, detail] = parts(line)
      if (!isRole(role)) {
        return setProblem(
          `Each step needs a role after a |: ${STEP_ROLES.join(", ")}. See "${text}".`,
        )
      }
      stepRows.push({
        key: keyOf(text, stepKeys, `step-${stepRows.length + 1}`),
        text,
        role,
        ...(detail ? { detail } : {}),
      })
    }
    if (stepRows.length === 0) return setProblem("Add at least one step.")

    const fields: SpecFields = {
      outcome: cleanOutcome,
      outOfScope: lines(scope),
      riskTier: tier,
      riskNote: cleanNote,
      checks: checkRows,
      steps: stepRows,
    }
    const parsed = specFieldsSchema.safeParse(fields)
    if (!parsed.success) {
      return setProblem(
        `The spec is not valid: ${parsed.error.issues[0]?.message ?? "see its text"}.`,
      )
    }
    setProblem(null)
    onCreate({ slug, title: cleanTitle, repo: cleanRepo, fields })
  }

  return (
    <form
      aria-label="New spec"
      onSubmit={submit}
      noValidate
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-background p-3"
    >
      {goalName ? (
        <p className="m-0 text-xs text-muted-foreground wrap-anywhere">{`For the goal: ${goalName}`}</p>
      ) : null}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-title`}>Title</Label>
        <Input
          id={`${id}-title`}
          className="min-h-touch"
          maxLength={200}
          value={title}
          disabled={disabled}
          onChange={(event) => setTitle(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-repo`}>Repo</Label>
        <Input
          id={`${id}-repo`}
          className="min-h-touch font-mono"
          value={repo}
          disabled={disabled}
          onChange={(event) => setRepo(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-outcome`}>Outcome</Label>
        <Textarea
          id={`${id}-outcome`}
          className="min-h-touch"
          maxLength={2000}
          value={outcome}
          disabled={disabled}
          onChange={(event) => setOutcome(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-tier`}>Risk tier</Label>
        <select
          id={`${id}-tier`}
          className={SELECT_CLASS}
          value={tier}
          disabled={disabled}
          onChange={(event) => setTier(Number(event.target.value) as RiskTier)}
        >
          {RISK_TIERS.map((t) => (
            <option key={t} value={t}>
              {RISK_TIER_LABELS[t]}
            </option>
          ))}
        </select>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-note`}>Risk note</Label>
        <Input
          id={`${id}-note`}
          className="min-h-touch"
          maxLength={300}
          value={note}
          disabled={disabled}
          onChange={(event) => setNote(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-checks`}>Acceptance checks</Label>
        <Textarea
          id={`${id}-checks`}
          className="min-h-touch font-mono"
          aria-describedby={`${id}-checks-hint`}
          value={checks}
          disabled={disabled}
          onChange={(event) => setChecks(event.target.value)}
        />
        <span id={`${id}-checks-hint`} className="text-xs text-muted-foreground">
          One per line: text | method ({CHECK_METHODS.join(", ")}). A metric check may add a third
          part, for example 14 days.
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-scope`}>Out of scope</Label>
        <Textarea
          id={`${id}-scope`}
          className="min-h-touch"
          aria-describedby={`${id}-scope-hint`}
          value={scope}
          disabled={disabled}
          onChange={(event) => setScope(event.target.value)}
        />
        <span id={`${id}-scope-hint`} className="text-xs text-muted-foreground">
          One per line. Optional.
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-steps`}>Steps</Label>
        <Textarea
          id={`${id}-steps`}
          className="min-h-touch font-mono"
          aria-describedby={`${id}-steps-hint`}
          value={steps}
          disabled={disabled}
          onChange={(event) => setSteps(event.target.value)}
        />
        <span id={`${id}-steps-hint`} className="text-xs text-muted-foreground">
          One per line: text | role ({STEP_ROLES.join(", ")}). A third part adds a detail, for
          example about 2 attempts.
        </span>
      </div>
      {problem || error ? (
        <p role="alert" className="m-0 text-xs text-destructive wrap-anywhere">
          {problem ?? error}
        </p>
      ) : null}
      {blocked ? (
        <output className="block text-xs text-muted-foreground wrap-anywhere">
          {BUSY_MESSAGE}
        </output>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="min-h-touch px-4" disabled={disabled}>
          Create spec
        </Button>
        <Button type="button" variant="outline" className="min-h-touch px-4" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
