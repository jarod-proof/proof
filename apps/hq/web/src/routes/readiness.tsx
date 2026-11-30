import { createRoute } from "@tanstack/react-router"

import { Readiness } from "../containers/readiness"
import { appRoute } from "./app"

export const readinessRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/readiness",
  component: Readiness,
})
