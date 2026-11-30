import { Button } from "@proof/ui/components/ui/button"

import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_EVENTS,
  type NotificationChannel,
  type NotificationEvent,
} from "../../../src/policy/constants"
import type { PolicyConfigView, ViolationView } from "../api/schemas"
import { EnforcementLabel, type Enforcement } from "./enforcement-label"
import { ViolationList } from "./violation-list"

const EVENT_LABELS: Record<NotificationEvent, string> = {
  tier1_approval: "Tier 1 approval needed",
  guardrail_tripped: "Guardrail tripped",
  factory_silent: "Factory silent",
  question_no_default: "Agent question with no default",
  everything_else: "Everything else",
}

const CHANNEL_LABELS: Record<NotificationChannel, string> = {
  push: "Push",
  digest: "Digest",
  off: "Off",
}

/**
 * Where each kind of alert should go. hq records the choice; it says whether anything acts on it
 * (today nothing does: there is no push relay), from its own `enforcement.notifications`.
 */
export function NotificationRules({
  value,
  onChange,
  enforcement,
  violations,
}: {
  value: PolicyConfigView["notifications"]
  onChange(event: NotificationEvent, channel: NotificationChannel): void
  enforcement: Enforcement
  violations: readonly ViolationView[]
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ul className="m-0 flex list-none flex-col p-0">
        {NOTIFICATION_EVENTS.map((event) => (
          <li
            key={event}
            className="flex flex-col gap-1.5 border-t border-border py-2 text-[12.5px] sm:flex-row sm:items-start sm:gap-3"
          >
            <span className="min-w-0 text-soft sm:flex-[0_0_40%]">{EVENT_LABELS[event]}</span>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <fieldset className="m-0 flex min-w-0 gap-1 border-0 p-0">
                <legend className="sr-only">Notify for {EVENT_LABELS[event]}</legend>
                {NOTIFICATION_CHANNELS.map((channel) => (
                  <Button
                    key={channel}
                    type="button"
                    variant={value[event] === channel ? "default" : "outline"}
                    aria-pressed={value[event] === channel}
                    className="min-h-touch min-w-0 flex-1 px-1.5 text-xs"
                    onClick={() => {
                      if (value[event] !== channel) onChange(event, channel)
                    }}
                  >
                    {CHANNEL_LABELS[channel]}
                  </Button>
                ))}
              </fieldset>
              <ViolationList
                violations={violations.filter((v) => v.path === `notifications.${event}`)}
              />
            </div>
          </li>
        ))}
      </ul>
      <ViolationList
        violations={violations.filter(
          (v) => !NOTIFICATION_EVENTS.some((event) => v.path === `notifications.${event}`),
        )}
      />
      <EnforcementLabel
        value={enforcement}
        detail={enforcement === "recorded" ? "no push relay yet" : undefined}
      />
    </div>
  )
}
