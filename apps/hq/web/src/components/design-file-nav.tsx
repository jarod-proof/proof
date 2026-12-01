import { Button } from "@proof/ui/components/ui/button"
import { Input } from "@proof/ui/components/ui/input"
import { Label } from "@proof/ui/components/ui/label"
import { Textarea } from "@proof/ui/components/ui/textarea"
import { Link } from "@tanstack/react-router"
import { useId, useState } from "react"

import { DESIGN_BRIEF_MAX, DESIGN_NAME_MAX } from "../../../src/operations/design-schemas"
import type { DesignSummary } from "../api/schemas"

const TONE = { blue: "text-primary", amber: "text-solar", teal: "text-success" } as const
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SLUG_MAX = 80

/** A name as a slug: lower-case words joined by hyphens. */
export function slugOf(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, "")
}

export interface RequestDesignInput {
  name: string
  slug: string
  extension: "html" | "svg" | "md"
  brief?: string
  specSlug?: string
}

export interface RequestDesignProps {
  /** The specs a design can be linked to (none: the field is left out). */
  specOptions: { slug: string; title: string }[]
  /** A write is on its way. */
  pending: boolean
  /** Why a design cannot be requested now (no repository known), or null. */
  disabledReason: string | null
  onRequestDesign(input: RequestDesignInput): void
  defaultOpen?: boolean
}

const FIELD =
  "min-h-touch w-full min-w-0 rounded-lg border-[1.5px] border-input bg-background px-3 text-sm text-foreground disabled:cursor-not-allowed disabled:border-dashed disabled:text-muted-foreground"

/** The "Request design" button and the inline form behind it: one request per Send. */
export function RequestDesignForm({
  specOptions,
  pending,
  disabledReason,
  onRequestDesign,
  defaultOpen = false,
}: RequestDesignProps) {
  const id = useId()
  const [open, setOpen] = useState(defaultOpen)
  const [name, setName] = useState("")
  const [slug, setSlug] = useState<string | null>(null)
  const [extension, setExtension] = useState<RequestDesignInput["extension"]>("svg")
  const [brief, setBrief] = useState("")
  const [spec, setSpec] = useState("")
  const shownSlug = slug ?? slugOf(name)
  const valid = name.trim() !== "" && SLUG.test(shownSlug) && shownSlug.length <= SLUG_MAX
  const blocked = pending || disabledReason !== null
  const reasonId = `${id}-reason`

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Button
        type="button"
        variant="outline"
        className="min-h-touch border-input px-4"
        aria-expanded={open && disabledReason === null}
        aria-describedby={disabledReason ? reasonId : undefined}
        disabled={disabledReason !== null}
        onClick={() => setOpen((was) => !was)}
      >
        Request design
      </Button>
      {disabledReason ? (
        <p id={reasonId} className="m-0 text-xs text-faint">
          {disabledReason}
        </p>
      ) : null}
      {open && disabledReason === null ? (
        <form
          aria-label="Request a design"
          className="flex min-w-0 flex-col gap-2 rounded-control border border-border bg-background p-2.5"
          onSubmit={(event) => {
            event.preventDefault()
            if (!valid || blocked) return
            const text = brief.trim()
            onRequestDesign({
              name: name.trim(),
              slug: shownSlug,
              extension,
              ...(text === "" ? {} : { brief: text }),
              ...(spec === "" ? {} : { specSlug: spec }),
            })
          }}
        >
          <Label htmlFor={`${id}-name`}>Name</Label>
          <Input
            id={`${id}-name`}
            className="min-h-touch"
            maxLength={DESIGN_NAME_MAX}
            value={name}
            disabled={pending}
            onChange={(event) => setName(event.target.value)}
          />
          <Label htmlFor={`${id}-slug`}>Slug</Label>
          <Input
            id={`${id}-slug`}
            className="min-h-touch font-mono"
            maxLength={SLUG_MAX}
            value={shownSlug}
            aria-invalid={shownSlug !== "" && !SLUG.test(shownSlug)}
            disabled={pending}
            onChange={(event) => setSlug(event.target.value)}
          />
          <Label htmlFor={`${id}-ext`}>File type</Label>
          <select
            id={`${id}-ext`}
            className={FIELD}
            value={extension}
            disabled={pending}
            onChange={(event) =>
              setExtension(event.target.value as RequestDesignInput["extension"])
            }
          >
            <option value="svg">svg (an image with pins)</option>
            <option value="html">html (shown as source)</option>
            <option value="md">md (shown as source)</option>
          </select>
          <Label htmlFor={`${id}-brief`}>Brief</Label>
          <Textarea
            id={`${id}-brief`}
            className="min-h-touch"
            maxLength={DESIGN_BRIEF_MAX}
            value={brief}
            disabled={pending}
            onChange={(event) => setBrief(event.target.value)}
          />
          {specOptions.length > 0 ? (
            <>
              <Label htmlFor={`${id}-spec`}>Spec</Label>
              <select
                id={`${id}-spec`}
                className={FIELD}
                value={spec}
                disabled={pending}
                onChange={(event) => setSpec(event.target.value)}
              >
                <option value="">No spec</option>
                {specOptions.map((option) => (
                  <option key={option.slug} value={option.slug}>
                    {option.title}
                  </option>
                ))}
              </select>
            </>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" className="min-h-touch px-4" disabled={!valid || blocked}>
              Send request
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-touch border-input px-4"
              disabled={pending}
              onClick={() => setOpen(false)}
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  )
}

/** The `design/` files: name, and the status in its tone, beside a Request design button. */
export function DesignFileNav({
  designs,
  currentSlug,
  ...request
}: { designs: DesignSummary[]; currentSlug: string | null } & RequestDesignProps) {
  return (
    <nav aria-label="Design files" className="flex min-w-0 flex-col gap-1.5">
      <h2 className="m-0 mb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        design/
      </h2>
      {designs.map((design) => {
        const current = design.slug === currentSlug
        return (
          <Link
            key={design.id}
            to="/designs/$designSlug"
            params={{ designSlug: design.slug }}
            aria-current={current ? "page" : undefined}
            className={`flex min-h-touch min-w-0 flex-col justify-center gap-0.5 rounded-control border px-3 py-2 ${
              current ? "border-input bg-accent" : "border-transparent hover:bg-accent"
            }`}
          >
            <span className="font-mono text-xs text-foreground wrap-anywhere">
              {design.path.replace(/^design\//, "")}
            </span>
            <span data-status="" className={`text-[11px] ${TONE[design.status.tone]}`}>
              {design.status.label}
            </span>
          </Link>
        )
      })}
      <RequestDesignForm {...request} />
    </nav>
  )
}
