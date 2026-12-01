import { createRoute, useParams } from "@tanstack/react-router"

import { Intent } from "../containers/intent"
import { appRoute } from "./app"

function IntentSpecScreen() {
  // `strict: false`: the route cannot name itself in its own initializer, and the one param is a string.
  const { specSlug = "" } = useParams({ strict: false })
  return <Intent specSlug={specSlug} />
}

/** One spec (`/intent/<slug>`). */
export const intentSpecRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/intent/$specSlug",
  component: IntentSpecScreen,
})
