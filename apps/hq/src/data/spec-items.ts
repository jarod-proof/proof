// Create work items from a spec's planned steps, idempotently. An item is an ordinary Phase 4
// `manual` item that waits in triage: nothing here makes an attempt, a label, a comment or a model
// session, so a click that creates items starts no work. One step is one item however often the
// call repeats: the step's stable ref makes `createManualItem` return the item it already made, and
// the link row (unique per step and per item) says which step it belongs to.
import type { Database } from "@proof/db"
import { AppError } from "@proof/errors"
import { and, eq } from "drizzle-orm"

import { specItemLinks, workItems } from "../db/schema"
import { stepItemBody, stepItemRef } from "../intent/progress"
import { displayId } from "../work/machine"
import { readSpec } from "./specs"
import { createManualItem } from "./work-items"

export interface StepItem {
  stepKey: string
  itemId: string
  displayId: string
}

/**
 * Make an item for each step of the spec's newest body that has none, in order, and link it.
 * `created` holds the steps this call linked, `existing` the steps that already had their item
 * (linked before, or linked meanwhile by a concurrent call). A step a later refinement removed keeps
 * its item and is in neither list (the spec read reports it as a removed link). Each step is its
 * own commit: an item made before a crash is found again by its ref, and the retry only links it.
 */
export async function createItemsFromSpec(
  db: Database,
  input: { specId: string; founderId: string; now: Date },
): Promise<{ created: StepItem[]; existing: StepItem[] }> {
  const spec = await readSpec(db, input.specId)
  if (!spec.readable || !spec.fields) {
    throw new AppError("BAD_REQUEST", "This spec cannot be read", {
      hint: "Fix the spec text, then create its items.",
    })
  }
  const created: StepItem[] = []
  const existing: StepItem[] = []
  const total = spec.fields.steps.length
  for (const [index, step] of spec.fields.steps.entries()) {
    const linked = spec.steps.find((s) => s.key === step.key)?.item
    if (linked) {
      existing.push({ stepKey: step.key, itemId: linked.id, displayId: linked.displayId })
      continue
    }
    const made = await createManualItem(db, {
      title: step.text,
      body: stepItemBody({ title: spec.title, slug: spec.slug }, step, index + 1, total),
      repo: spec.repo,
      ref: stepItemRef(spec.id, step.key),
      founderId: input.founderId,
      now: input.now,
    })
    const inserted = await db
      .insert(specItemLinks)
      .values({
        specId: spec.id,
        stepKey: step.key,
        itemId: made.itemId,
        createdBy: input.founderId,
        createdAt: input.now,
      })
      .onConflictDoNothing()
      .returning({ stepKey: specItemLinks.stepKey })
    // Read the link back: a concurrent call may have linked the step first, and its item is this
    // one (same ref). Whatever the table holds is the answer.
    const [link] = await db
      .select({ itemId: specItemLinks.itemId, number: workItems.number })
      .from(specItemLinks)
      .innerJoin(workItems, eq(workItems.id, specItemLinks.itemId))
      .where(and(eq(specItemLinks.specId, spec.id), eq(specItemLinks.stepKey, step.key)))
    if (!link) throw new AppError("INTERNAL", "The step's item was not linked")
    const stepItem = { stepKey: step.key, itemId: link.itemId, displayId: displayId(link.number) }
    if (inserted.length > 0) created.push(stepItem)
    else existing.push(stepItem)
  }
  return { created, existing }
}
