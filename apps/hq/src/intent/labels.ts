import type { CheckMethod } from "./constants"

export function checkMethodLabel(method: CheckMethod, detail?: string): string {
  switch (method) {
    case "metric":
      return detail ? `verifier · goal metric · ${detail}` : "verifier · goal metric"
    case "manual":
      return "founder check"
    default:
      return method
  }
}
