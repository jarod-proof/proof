import { AppError } from "@proof/errors"

import type { EntryKind } from "../db/schema"
import { parseSpecBody } from "../intent/spec-body"

/**
 * A spec is accepted only when its body parses strictly through `parseSpecBody` (its text is
 * exactly the rendering of its fields). Throws BAD_REQUEST with the parser's reason; a no-op for
 * every other kind. The data functions every path shares call it: propose, approve and edit.
 */
export function guardSpecBody(kind: EntryKind, body: unknown): void {
  if (kind !== "spec") return
  const parsed = parseSpecBody(body)
  if (!parsed.ok) {
    throw new AppError("BAD_REQUEST", parsed.reason, {
      hint: "A spec body is the fields of a spec and the text they render to, nothing else.",
    })
  }
}
