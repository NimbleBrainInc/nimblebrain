/**
 * Canonical brand palette — the single source of truth for the host's theme.
 *
 * Every value the shell renders (web/src/index.css `:root`/`.dark`) and every
 * value injected into embedded-app iframes (web/src/bridge/theme.ts) derives
 * from this module. Change a color here once → the shell re-themes AND every
 * iframe app updates. Do not hand-define palette values anywhere else.
 *
 * Color values are stored as `[light, dark]` tuples. Non-color design-token
 * scales (type, weights, radii) are mode-independent; shadows differ by mode.
 *
 * This is a leaf module: no DOM, no React, no import from `bridge/theme.ts`.
 */

export type Mode = "light" | "dark";

/** `[light, dark]` value pair. */
export type Pair = readonly [light: string, dark: string];

/** Pick the value for a mode from a `[light, dark]` pair. */
export function pick(pair: Pair, mode: Mode): string {
  return mode === "dark" ? pair[1] : pair[0];
}

/**
 * Font stacks. `sans` and `heading` are one family — hierarchy comes from
 * weight and size, not from a display/text style split. `reading` is the
 * exception and is scoped to agent prose in chat, the only surface where
 * reading beats scanning; it is a screen-text serif, never a display serif.
 * All are served from the web build: `sans`/`heading`/`reading` declared in
 * `src/fonts.css`, `mono` via Fontsource.
 */
export const fonts = {
  sans: "'Hanken Grotesk', system-ui, sans-serif",
  heading: "'Hanken Grotesk', system-ui, sans-serif",
  reading: "'Newsreader', Georgia, serif",
  mono: "'JetBrains Mono Variable', ui-monospace, SFMono-Regular, monospace",
} as const;

/**
 * The page gutter: the inset between the main column's edge and the page's
 * content. The host owns the value, as it owns colour, font and radius. Host
 * chrome and pages inset by it; an app gets the value and decides where to
 * inset, because the host never pads an app's slot (an app may need an
 * edge-to-edge pane).
 *
 * The gutter narrows when the main column, which an app's iframe fills, is at
 * or under `narrowBreakpointPx` wide. Apps receive both widths
 * (`--nb-gutter-wide`, `--nb-gutter-narrow`, in `projections.ts`). The
 * breakpoint is the Synapse kit's own and cannot be sent, so the host narrows
 * at the kit's `GUTTER_NARROW_BREAKPOINT`. The widths stay at 1.5rem and 1rem
 * because apps built on synapse 0.37 or earlier read no host value and have
 * those baked in. `palette.test.ts` holds both.
 */
export const spacing = {
  gutter: "1.5rem",
  gutterNarrow: "1rem",
  narrowBreakpointPx: 640,
} as const;

/** Layout constants (mode-independent; `:root` only). */
export const layout = {
  "--sidebar-width": "240px",
  "--sidebar-width-collapsed": "64px",
} as const;

/**
 * shadcn semantic colors, in `index.css` `:root`/`.dark` order. These are the
 * values the Tailwind `@theme inline` block aliases as `--color-*`.
 */
export const colors = {
  background: ["#ffffff", "#121215"],
  foreground: ["#09090b", "#f4f4f6"],
  card: ["#ffffff", "#1c1c21"],
  "card-foreground": ["#09090b", "#f4f4f6"],
  popover: ["#ffffff", "#222228"],
  "popover-foreground": ["#09090b", "#f4f4f6"],
  // NimbleBrain Electric Blue. The single accent: every primary action, focus
  // ring, and live state. There is no second accent hue; status colors are the
  // only other hues in the interface.
  primary: ["#1433F9", "#709bff"],
  "primary-foreground": ["#ffffff", "#000000"],
  secondary: ["#f4f4f5", "#26262d"],
  "secondary-foreground": ["#09090b", "#f4f4f6"],
  muted: ["#f4f4f5", "#26262d"],
  "muted-foreground": ["#5c5c66", "#a6a6b0"],
  accent: ["#f4f4f5", "#26262d"],
  "accent-foreground": ["#09090b", "#f4f4f6"],
  destructive: ["#c02a24", "#f77970"],
  "destructive-foreground": ["#ffffff", "#000000"],
  // Translucent 10% tints of `foreground` and `destructive`, used as the chat
  // bubble fill and the failed-tool-call ground. They are alpha values rather
  // than `color-mix(… 10%, transparent)` because Tailwind emits every
  // `color-mix()` in a color property as a pair: the real value behind an
  // `@supports` test, and an unguarded FIRST OPERAND for browsers that fail it
  // — dropping both the percentage and the transparency. That fallback is
  // emitted after any fallback we declare ourselves, so it cannot be
  // pre-empted, and it resolves to the same value as the text painted on top:
  // 1.000:1. `rgba()` gets no such pair, and being translucent it still
  // composites over whichever surface the element lands on, which is the whole
  // reason the tint was mixed rather than fixed.
  //
  // The channels must track their source token. `contrast.test.ts` asserts that.
  "foreground-tint": ["rgba(9, 9, 11, 0.1)", "rgba(244, 244, 246, 0.1)"],
  "destructive-tint": ["rgba(192, 42, 36, 0.1)", "rgba(247, 121, 112, 0.1)"],
  border: ["#e4e4e7", "#303038"],
  input: ["#d4d4d8", "#3b3b46"],
  ring: ["#1433F9", "#709bff"],
  success: ["#0f7a4f", "#3fbf85"],
  warning: ["#8a5f0a", "#e0aa3c"],
  processing: ["#6d3ecf", "#ab90ff"],
  "processing-light": ["#f0ecfd", "#211d38"],
  "info-light": ["#eaf0ff", "#212a3d"],
  // Skill-scope tones for the Context Ledger — one hue per tier (org /
  // workspace / user / provided, which the ledger labels "connector").
  // Shell-only (no ext-apps projection); shape and
  // label carry the distinction too, so color never encodes it alone. Every
  // one clears 3:1 against `card` in both modes (WCAG 1.4.11) — they carry
  // information, so they are not decorative. They are also deliberately
  // distinct from `primary` and from every status hue: a tier that renders in
  // the warning amber or the success green reads as a status, not a scope.
  "scope-org": ["#1d4ed8", "#a3bcff"],
  "scope-workspace": ["#0e7490", "#4dd0e1"],
  "scope-user": ["#7c3aed", "#b79bfc"],
  "scope-connector": ["#a13d0f", "#f0894f"],
  // Categorical chart series, in assignment order. A chart that splits a value
  // by a dimension (usage cost by model, workspace, user) paints its series
  // 1..N from these and the remainder in `muted-foreground`; a legend names
  // every series, so color never carries the distinction alone. Each clears
  // 4.5:1 against `card` in both modes, and they stay perceptually distinct
  // from each other — `contrast.test.ts` asserts both.
  "chart-1": ["#2f5fd0", "#6f93e8"],
  "chart-2": ["#0e7c86", "#3cc4cf"],
  "chart-3": ["#b45309", "#f0a24a"],
  "chart-4": ["#7c3aed", "#b39afb"],
  "chart-5": ["#be185d", "#f27aa8"],
  sidebar: ["#fafafa", "#17171b"],
  "sidebar-foreground": ["#5c5c66", "#a6a6b0"],
  "sidebar-border": ["#e4e4e7", "#303038"],
  "sidebar-hover": ["#f4f4f5", "#212128"],
  // The active sidebar row, as an opaque token so a brand can fill the row
  // with its highlight color. Light mode is `sidebar-foreground` at 10% over
  // `sidebar`; dark mode sets the row explicitly, a step above `sidebar-hover`.
  "sidebar-active": ["#eaeaeb", "#2a2a33"],
  "sidebar-active-foreground": ["#09090b", "#f4f4f6"],
  // The tooltip pill (`components/ui/tooltip.tsx`): a dark chip in both modes,
  // lifted off the black ground in dark mode so it still reads as a surface.
  tooltip: ["#18181b", "#383842"],
  "tooltip-foreground": ["#fafafa", "#fafafa"],
} as const satisfies Record<string, Pair>;

/**
 * Values used only by the ext-apps token projection (no clean shadcn-name
 * equivalent in `index.css`). Kept here so the palette is the full union and
 * the ext-apps projection never hardcodes a value.
 */
export const extOnlyColors = {
  "background-tertiary": ["#f4f4f5", "#26262d"],
  // Ext-apps only: `paletteToRootCss` emits `colors`, so the shell never sees
  // these. They reach embedded iframes via `paletteToExtAppsTokens`, which is
  // the only place they meet, and `contrast.test.ts` checks exactly that pair.
  "text-tertiary": ["#6b6b73", "#9595a0"],
} as const satisfies Record<string, Pair>;

/**
 * Mode-independent typography scale. Consumed two ways:
 *   - the shell `:root` (via `paletteToRootCss`), aliased into Tailwind's
 *     `--text-*` namespace in `index.css` so components use `text-2xs`…`text-lg`
 *     instead of hand-set `text-[11px]`.
 *   - the ext-apps iframe token map (via `paletteToExtAppsTokens`).
 *
 * `xs`–`lg` match Tailwind's default sizes (now single-sourced here). `2xs`/`3xs`
 * are the sub-`xs` steps the dense shell needs (sidebar rows, counts, metadata),
 * collapsing the prior ad-hoc `text-[9px]`…`text-[11px]` values onto the scale.
 */
export const typeScale = {
  "--font-weight-normal": "400",
  "--font-weight-medium": "500",
  "--font-weight-semibold": "600",
  "--font-weight-bold": "700",
  "--font-text-3xs-size": "0.625rem",
  "--font-text-3xs-line-height": "0.875rem",
  "--font-text-2xs-size": "0.6875rem",
  "--font-text-2xs-line-height": "1rem",
  "--font-text-xs-size": "0.75rem",
  "--font-text-xs-line-height": "1rem",
  "--font-text-sm-size": "0.875rem",
  "--font-text-sm-line-height": "1.25rem",
  "--font-text-base-size": "1rem",
  "--font-text-base-line-height": "1.5rem",
  "--font-text-lg-size": "1.125rem",
  "--font-text-lg-line-height": "1.75rem",
  "--font-heading-sm-size": "1.25rem",
  "--font-heading-sm-line-height": "1.75rem",
  "--font-heading-md-size": "1.5rem",
  "--font-heading-md-line-height": "2rem",
  "--font-heading-lg-size": "2rem",
  "--font-heading-lg-line-height": "2.5rem",
} as const;

/** Mode-independent layout scale (ext-apps token names → value). */
export const radiusScale = {
  "--border-radius-xs": "0.25rem",
  "--border-radius-sm": "0.5rem",
  "--border-radius-md": "0.75rem",
  "--border-radius-lg": "1rem",
  "--border-radius-xl": "1.5rem",
  "--border-width-regular": "1px",
} as const;

/** Mode-dependent effect tokens (ext-apps token names → value). */
export const shadows = {
  light: {
    "--shadow-hairline": "0 0 0 1px rgba(0,0,0,0.06)",
    "--shadow-sm": "0 1px 2px rgba(0,0,0,0.05)",
    "--shadow-md": "0 4px 6px -1px rgba(0,0,0,0.1)",
    "--shadow-lg": "0 10px 15px -3px rgba(0,0,0,0.1)",
  },
  dark: {
    "--shadow-hairline": "0 0 0 1px rgba(255,255,255,0.06)",
    "--shadow-sm": "0 1px 2px rgba(0,0,0,0.3)",
    "--shadow-md": "0 4px 6px -1px rgba(0,0,0,0.4)",
    "--shadow-lg": "0 10px 15px -3px rgba(0,0,0,0.4)",
  },
} as const satisfies Record<Mode, Record<string, string>>;
