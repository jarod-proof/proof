import { createRoute, useParams, useSearch } from "@tanstack/react-router"

import { Design } from "../containers/design"
import { appRoute } from "./app"

function DesignScreen() {
  // `strict: false`: the route cannot name itself in its own initializer.
  const { designSlug = "" } = useParams({ strict: false })
  const { v } = useSearch({ strict: false }) as { v?: number }
  return <Design key={designSlug} designSlug={designSlug} version={v} />
}

/** One design (`/designs/<slug>`, `?v=<n>` for a version). */
export const designRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/designs/$designSlug",
  validateSearch: (search: Record<string, unknown>): { v?: number } => {
    const v = typeof search.v === "string" ? Number(search.v) : search.v
    return typeof v === "number" && Number.isInteger(v) && v >= 1 ? { v } : {}
  },
  component: DesignScreen,
})
