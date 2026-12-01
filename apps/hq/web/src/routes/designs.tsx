import { createRoute } from "@tanstack/react-router"

import { Designs } from "../containers/design"
import { appRoute } from "./app"

/** Designs: replaces itself with the first design in review (`/designs`). */
export const designsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/designs",
  component: Designs,
})
