import type { CommentState } from "../api/schemas"

// A pin sits on a 5 percent grid. Tailwind only writes the classes it can read as whole words in a
// source file, and the app has no inline style, so each of the 21 values per axis is written out
// here as a literal class name. `Math.round(v / 5)` is the index.
const LEFT = [
  "left-[0%]",
  "left-[5%]",
  "left-[10%]",
  "left-[15%]",
  "left-[20%]",
  "left-[25%]",
  "left-[30%]",
  "left-[35%]",
  "left-[40%]",
  "left-[45%]",
  "left-[50%]",
  "left-[55%]",
  "left-[60%]",
  "left-[65%]",
  "left-[70%]",
  "left-[75%]",
  "left-[80%]",
  "left-[85%]",
  "left-[90%]",
  "left-[95%]",
  "left-[100%]",
] as const
const TOP = [
  "top-[0%]",
  "top-[5%]",
  "top-[10%]",
  "top-[15%]",
  "top-[20%]",
  "top-[25%]",
  "top-[30%]",
  "top-[35%]",
  "top-[40%]",
  "top-[45%]",
  "top-[50%]",
  "top-[55%]",
  "top-[60%]",
  "top-[65%]",
  "top-[70%]",
  "top-[75%]",
  "top-[80%]",
  "top-[85%]",
  "top-[90%]",
  "top-[95%]",
  "top-[100%]",
] as const

/** A position a pin may take: a whole number from 0 to 100. */
export const isAnchorValue = (v: number): boolean => Number.isInteger(v) && v >= 0 && v <= 100

/** The two classes that put a pin at (x, y) percent, snapped to the 5 percent grid. */
export function pinPosition(x: number, y: number): { left: string; top: string } {
  return { left: LEFT[Math.round(x / 5)] as string, top: TOP[Math.round(y / 5)] as string }
}

export interface PinItem {
  number: number
  state: CommentState
  x: number
  y: number
}

/**
 * The comment pins, laid over an image of the design (the box around the image is `relative`; this
 * layer is `absolute inset-0` and lets clicks through except on the pins themselves). A pin is 28 px
 * to look at and a 44 px button to hit. Open and waiting comments are solar, resolved ones success;
 * a pin whose anchor is not a whole number from 0 to 100 is not drawn.
 */
export function PinLayer({ pins, onPick }: { pins: PinItem[]; onPick(number: number): void }) {
  return (
    <div className="pointer-events-none absolute inset-0">
      {pins
        .filter((pin) => isAnchorValue(pin.x) && isAnchorValue(pin.y))
        .map((pin) => {
          const state = pin.state === "resolved" ? "resolved" : "open"
          const at = pinPosition(pin.x, pin.y)
          return (
            <button
              key={pin.number}
              type="button"
              aria-label={`Comment ${pin.number}, ${state}`}
              className={`pointer-events-auto absolute ${at.left} ${at.top} flex min-h-touch min-w-touch -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-0 bg-transparent p-0`}
              onClick={() => onPick(pin.number)}
            >
              <span
                aria-hidden="true"
                className={`flex size-7 items-center justify-center rounded-full border-2 border-background font-mono text-xs font-semibold text-primary-foreground ${state === "resolved" ? "bg-success" : "bg-solar"}`}
              >
                {pin.number}
              </span>
            </button>
          )
        })}
    </div>
  )
}
