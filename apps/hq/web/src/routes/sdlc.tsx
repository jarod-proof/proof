import { createRoute, useSearch } from "@tanstack/react-router"

import { SDLC_RANGES, type SdlcRange } from "../../../src/metrics/constants"
import { Sdlc } from "../containers/sdlc"
import { appRoute } from "./app"

const DEFAULT_RANGE: SdlcRange = "7d"

function SdlcScreen() {
  // `strict: false`: the route cannot name itself in its own initializer.
  const { range } = useSearch({ strict: false }) as { range?: SdlcRange }
  // `strict: false` hands back the URL's own value, so a range that is not one is checked again.
  const valid = (SDLC_RANGES as readonly unknown[]).includes(range) ? range : undefined
  return <Sdlc range={valid ?? DEFAULT_RANGE} />
}

/** SDLC (`/sdlc?range=24h|7d|30d`, default 7d); a range that is not one is the default. */
export const sdlcRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/sdlc",
  validateSearch: (search: Record<string, unknown>): { range?: SdlcRange } =>
    (SDLC_RANGES as readonly unknown[]).includes(search.range)
      ? { range: search.range as SdlcRange }
      : {},
  component: SdlcScreen,
})
