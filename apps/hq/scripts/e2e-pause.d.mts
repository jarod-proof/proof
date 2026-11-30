export const SEED_PAUSE_NOTE: string
export type PauseVerdict =
  | { action: "none" }
  | { action: "resume" }
  | { action: "report"; message: string }
export function pauseVerdict(
  pause: { paused: boolean; since?: string | null; note?: string | null } | null | undefined,
  own: { notes: string[]; notBefore: Date },
): PauseVerdict
