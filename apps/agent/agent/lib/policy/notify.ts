import { agentEnv } from "@proof/env/agent"
import { postToSlack } from "../digest/nightly.js"
import { log } from "../log.js"
import { escapeMrkdwn } from "../slack/proposal-card.js"

/**
 * The one alert a tripped guardrail has: what `guardPushedBranch` sends when a push moved a refused
 * path, a tag, the default branch, or left a credential on the sandbox.
 *
 * @remarks
 * A log line first, always, so a finding is never silent; then a Slack post to the channel the
 * nightly digest already reads (`SLACK_DIGEST_CHANNEL_ID`, `postToSlack`, offline-safe through
 * `offlineMode`). No new environment variable and no new Slack permission. This is a fixed alert on
 * a tripped guardrail, not the notification rules of the policy (those stay "Recorded, not
 * enforced"). The detail is escaped for Slack mrkdwn (`escapeMrkdwn`): it names refs and paths an
 * attacker chooses. It never throws: a missing channel or a failed post is logged and returned from.
 */

interface Logger {
  error(message: unknown, ...details: unknown[]): void
  warn(message: unknown, ...details: unknown[]): void
}

export interface NotifyDeps {
  post?: typeof postToSlack
  channel?: () => string | undefined
  log?: Logger
}

/**
 * What one alert may hold: Slack refuses a section block whose text is over 3000 characters
 * (`invalid_blocks`), the post would throw, and the founders would get no alert. The limit is on
 * the text AS POSTED, so it applies after escaping, which grows `<` and `>` to four characters and
 * `&` to five.
 */
const MAX_TEXT = 3000

/** A cut can land inside an entity (`&`, `&l`, `&am`, `&amp`): drop what is left of it. */
const PARTIAL_ENTITY = /&[a-z]{0,3}$/

const safely = (run: () => void): void => {
  try {
    run()
  } catch {
    // A logger that fails must not stop the alert.
  }
}

export async function notifyFounders(
  event: "guardrail_tripped",
  detail: string,
  deps: NotifyDeps = {},
): Promise<void> {
  const out = deps.log ?? log
  const post = deps.post ?? postToSlack
  // The detail carries names a hijacked implementer chooses (a branch, a tag, a path): Git allows
  // `<`, `>`, `&` and `|` in them, and Slack reads `<!channel>` and `<https://x|label>` as markup.
  // Escape it, THEN cut the escaped text to what Slack takes (a cut before the escape lets an
  // attacker's `<` run past the limit and suppress the alert), for the message and for its block;
  // the log keeps the raw text. Only the first MAX_TEXT raw characters can survive the cut.
  const prefix = `${event}: `
  const escaped = escapeMrkdwn(String(detail).slice(0, MAX_TEXT)).slice(0, MAX_TEXT - prefix.length)
  const text = `${prefix}${escaped.replace(PARTIAL_ENTITY, "")}`
  safely(() => out.error(`policy: ${event}`, detail))
  try {
    const channel = (
      deps.channel ?? (() => agentEnv("SLACK_DIGEST_CHANNEL_ID")?.trim() || undefined)
    )()
    if (channel === undefined || channel === "") {
      safely(() => out.warn("policy: the alert could not be sent (no digest channel)", event))
      return
    }
    await post({
      channel,
      text,
      blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
    })
  } catch (error) {
    safely(() => out.warn("policy: the alert could not be sent", error))
  }
}
