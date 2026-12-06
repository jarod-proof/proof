export const NAV_KEYS = [
  "digest",
  "board",
  "intent",
  "approvals",
  "designs",
  "sdlc",
  "tuning",
  "readiness",
  "runner",
] as const
export type NavKey = (typeof NAV_KEYS)[number]

/** A count the sidebar can badge; Phase 4 adds merge approvals and agent questions to the same one. */
export type BadgeKey = "pendingProposals"

export interface NavItem {
  key: NavKey
  label: string
  to:
    | "/digest"
    | "/work"
    | "/intent"
    | "/approvals"
    | "/designs"
    | "/sdlc"
    | "/tuning"
    | "/readiness"
    | "/runner"
    | (string & {})
  icon: NavKey
  badgeKey?: BadgeKey
}

/** Only the screens that exist, in NAV_KEYS order. A new screen adds one entry here. */
export const NAV_ITEMS: readonly NavItem[] = [
  { key: "digest", label: "Digest", to: "/digest", icon: "digest" },
  { key: "board", label: "Work", to: "/work", icon: "board" },
  { key: "intent", label: "Intent", to: "/intent", icon: "intent" },
  {
    key: "approvals",
    label: "Approvals",
    to: "/approvals",
    icon: "approvals",
    badgeKey: "pendingProposals",
  },
  { key: "designs", label: "Designs", to: "/designs", icon: "designs" },
  { key: "sdlc", label: "SDLC", to: "/sdlc", icon: "sdlc" },
  { key: "tuning", label: "Tuning", to: "/tuning", icon: "tuning" },
  { key: "readiness", label: "Readiness", to: "/readiness", icon: "readiness" },
  { key: "runner", label: "Runner & policy", to: "/runner", icon: "runner" },
]
