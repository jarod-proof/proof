import { z } from "zod"

/** Every object key path of a JSON value, arrays flattened; null and scalars end a path. */
function keyPaths(value: unknown, prefix = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => keyPaths(item, `${prefix}[]`))
  if (typeof value !== "object" || value === null) return []
  return Object.entries(value).flatMap(([key, child]) => [
    `${prefix}.${key}`,
    ...keyPaths(child, `${prefix}.${key}`),
  ])
}
export const keySet = (value: unknown): string => [...new Set(keyPaths(value))].sort().join("\n")

/**
 * A schema that holds a value to hq's own output schema AND to its exact key set: zod strips a key
 * it does not know, so a reply with a key hq's schema lacks would pass hq's schema; here it fails
 * (the parsed value and the original carry different keys). The result is the parsed value.
 */
export function strictOf<S extends z.ZodType>(schema: S) {
  return z.unknown().transform((value, ctx): z.infer<S> => {
    const parsed = schema.safeParse(value)
    if (!parsed.success) {
      ctx.addIssue({ code: "custom", message: parsed.error.message })
      return z.NEVER
    }
    if (keySet(parsed.data) !== keySet(value)) {
      ctx.addIssue({ code: "custom", message: "carries a key hq does not send, or lacks one" })
      return z.NEVER
    }
    return parsed.data as z.infer<S>
  })
}

/** The fake's clock: hq's `now` from its own status, one second later on every call. */
export function fakeClock(now: () => string): () => string {
  let n = 0
  return () => new Date(Date.parse(now()) + ++n * 1000).toISOString()
}
