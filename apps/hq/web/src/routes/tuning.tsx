import { createRoute } from "@tanstack/react-router"

import { Tuning } from "../containers/tuning"
import { appRoute } from "./app"

/** Tuning (`/tuning`): experiments, the tuner's proposals, earned autonomy and the change log. */
export const tuningRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/tuning",
  component: Tuning,
})
