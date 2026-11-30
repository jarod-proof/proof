import { useEffect, useState } from "react"

import { parseLines } from "./policy-draft"

/**
 * A text box over a list (one entry per line). It keeps the text as typed, so a newline at the end or
 * a blank line is not rewritten under the cursor, reports the parsed list on every change, and
 * follows the list when its owner changes it (Discard, a reload).
 */
export function useLinkedLines(value: readonly string[], onChange: (next: string[]) => void) {
  const [text, setText] = useState(value.join("\n"))
  useEffect(() => {
    setText((current) => {
      const typed = parseLines(current)
      return typed.length === value.length && typed.every((line, i) => line === value[i])
        ? current
        : value.join("\n")
    })
  }, [value])
  return {
    text,
    onText(next: string) {
      setText(next)
      onChange(parseLines(next))
    },
  }
}
