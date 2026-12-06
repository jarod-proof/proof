// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { NavIcon } from "../components/nav-icon"
import { NAV_ITEMS, NAV_KEYS } from "./nav"

describe("nav", () => {
  it("NAV_ITEMS holds Phase 6's seven items plus SDLC and Tuning in NAV_KEYS order, with unique keys and paths", () => {
    // Phase 6's seven: Digest, Work, Intent, Approvals, Designs, Readiness, Runner & policy.
    expect(NAV_ITEMS.map((item) => item.label)).toEqual([
      "Digest",
      "Work",
      "Intent",
      "Approvals",
      "Designs",
      "SDLC",
      "Tuning",
      "Readiness",
      "Runner & policy",
    ])
    expect(NAV_ITEMS.map((item) => item.to)).toEqual([
      "/digest",
      "/work",
      "/intent",
      "/approvals",
      "/designs",
      "/sdlc",
      "/tuning",
      "/readiness",
      "/runner",
    ])
    expect(NAV_ITEMS.map((item) => item.key)).toEqual([...NAV_KEYS])
    const order = NAV_ITEMS.map((item) => NAV_KEYS.indexOf(item.key))
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(new Set(NAV_ITEMS.map((item) => item.key)).size).toBe(NAV_ITEMS.length)
    expect(new Set(NAV_ITEMS.map((item) => item.to)).size).toBe(NAV_ITEMS.length)
  })

  it("Tuning sits between SDLC and Readiness, with its own key and icon and no badge", () => {
    const keys = NAV_ITEMS.map((item) => item.key)
    expect(keys.indexOf("tuning")).toBe(keys.indexOf("sdlc") + 1)
    expect(keys.indexOf("tuning")).toBe(keys.indexOf("readiness") - 1)
    expect(NAV_ITEMS.find((item) => item.key === "tuning")).toEqual({
      key: "tuning",
      label: "Tuning",
      to: "/tuning",
      icon: "tuning",
    })
  })

  it("Readiness sits between Tuning and Runner & policy, with its own key and icon and no badge", () => {
    const keys = NAV_ITEMS.map((item) => item.key)
    expect(keys.indexOf("readiness")).toBe(keys.indexOf("tuning") + 1)
    expect(keys.indexOf("readiness")).toBe(keys.indexOf("runner") - 1)
    expect(NAV_ITEMS.find((item) => item.key === "readiness")).toEqual({
      key: "readiness",
      label: "Readiness",
      to: "/readiness",
      icon: "readiness",
    })
  })

  it("SDLC sits between Designs and Tuning, with its own key and icon and no badge", () => {
    const keys = NAV_ITEMS.map((item) => item.key)
    expect(keys.indexOf("sdlc")).toBe(keys.indexOf("designs") + 1)
    expect(keys.indexOf("sdlc")).toBe(keys.indexOf("tuning") - 1)
    expect(NAV_ITEMS.find((item) => item.key === "sdlc")).toEqual({
      key: "sdlc",
      label: "SDLC",
      to: "/sdlc",
      icon: "sdlc",
    })
  })

  it("Intent and Designs have their own key and icon and no badge: design reviews count in Approvals", () => {
    expect(NAV_ITEMS.find((item) => item.key === "intent")).toEqual({
      key: "intent",
      label: "Intent",
      to: "/intent",
      icon: "intent",
    })
    expect(NAV_ITEMS.find((item) => item.key === "designs")).toEqual({
      key: "designs",
      label: "Designs",
      to: "/designs",
      icon: "designs",
    })
    const keys = NAV_ITEMS.map((item) => item.key)
    expect(keys.indexOf("intent")).toBe(keys.indexOf("board") + 1)
    expect(keys.indexOf("designs")).toBe(keys.indexOf("approvals") + 1)
  })

  it("Work is the board entry: key and icon board, no badge of its own", () => {
    const work = NAV_ITEMS.find((item) => item.label === "Work")
    expect(work).toEqual({ key: "board", label: "Work", to: "/work", icon: "board" })
  })

  it("only Approvals carries badgeKey pendingProposals", () => {
    const badged = NAV_ITEMS.filter((item) => item.badgeKey !== undefined)
    expect(badged.map((item) => [item.key, item.badgeKey])).toEqual([
      ["approvals", "pendingProposals"],
    ])
  })

  it("NavIcon draws an svg for every one of the nine NAV_KEYS", () => {
    expect(NAV_KEYS).toHaveLength(9)
    for (const name of NAV_KEYS) {
      const markup = renderToStaticMarkup(<NavIcon name={name} />)
      expect(markup, name).toMatch(/^<svg /)
      expect(markup, name).toContain('aria-hidden="true"')
    }
  })
})
