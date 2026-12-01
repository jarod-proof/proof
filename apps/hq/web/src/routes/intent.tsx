import { createRoute } from "@tanstack/react-router"

import { Intent } from "../containers/intent"
import { appRoute } from "./app"

/** Intent: the goals and the newest spec of the first active goal (`/intent`). */
export const intentRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/intent",
  component: () => <Intent />,
})
