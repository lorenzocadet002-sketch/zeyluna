import { zeylunaBrand } from "@rakazo/ui-tokens";
import { cn } from "./lib/utils.js";

/**
 * The official Zeyluna symbol: a geometric Z ending in a crescent, with the small blue
 * four-point star. Paths come from `packages/ui-tokens/assets/zeyluna-symbol.svg`; the Z uses
 * `currentColor` so the mark stays legible in light and dark themes. Decorative by default:
 * surfaces that show it also show the name in text.
 */
export function ZeylunaMark({ size = 40, className }: { size?: number; className?: string }) {
  return (
    <svg
      viewBox="0 0 100 100"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
      className={cn("shrink-0 text-foreground", className)}
    >
      <path
        fill="currentColor"
        d="M24 26 H66 V36 L39 66 C55 70 71 64 77 50 C78.5 47 79.3 44.5 79.5 42 C84 54 81 69 71 78 C57 90 34 86 17 77 L50 37 H24 Z"
      />
      <path
        fill={zeylunaBrand.star}
        d="M82 9 C83 15.5 84.5 17.5 91 19 C84.5 20.5 83 22.5 82 29 C81 22.5 79.5 20.5 73 19 C79.5 17.5 81 15.5 82 9 Z"
      />
    </svg>
  );
}
