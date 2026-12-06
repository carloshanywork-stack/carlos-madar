# MADAR V2 Design System (`Operate Mode`)

## 1. Design Philosophy
MADAR V2 is an industrial operations, maintenance, workshop, warehouse, and accounting ERP used daily in Arabic (`dir="rtl"`).
Following **Impeccable** principles for `Operate Mode`:
- **Clarity over decoration:** Predictable structure, clear visual hierarchy, and crisp tabular numbers (`font-variant-numeric: tabular-nums`).
- **Single source of truth:** Every color, radius, shadow, and font size is defined in `src/styles/tokens.css` and consumed via CSS custom properties (`var(--madar-*)`). Zero hard-coded hex colors in component or layout stylesheets.
- **RTL-first logical CSS:** Always use logical properties (`margin-inline-start`, `padding-inline-end`, `inset-inline-start`, `border-inline-start`) so Arabic layout alignment is exact.

## 2. Color Tokens
- **Primary Brand Accent:** Emerald (`#176d58` light / `#69c8a8` dark) reserved for primary actions, active navigation, and focus rings.
- **Surfaces:** Layered neutrals (`--madar-canvas` → `--madar-surface` → `--madar-surface-alt` → `--madar-raised`) with WCAG AA text contrast (`>= 4.5:1`).
- **Semantic States:** Success (`--madar-success`), Warning (`--madar-warning`), Danger (`--madar-danger`), Info (`--madar-info`).

## 3. Arabic Typography & Spacing Scale
- **Font Family:** `"Noto Sans Arabic", "Segoe UI", Tahoma, Arial, sans-serif` for prose/UI; `"IBM Plex Mono"` with `tabular-nums` for codes, IDs, and currency.
- **Minimum Readable Sizes:** `--madar-text-xs: 12px`, `--madar-text-sm: 13px`, `--madar-text-base: 14px`, `--madar-text-lg: 16px`, `--madar-text-xl: 18px`, `--madar-text-2xl: 22px`, `--madar-text-3xl: 28px`.
- **Spacing:** 4px base rhythm (`4, 8, 12, 16, 20, 24, 32`).
- **Touch Targets & Accessibility:** Interactive controls maintain `>= 40px` height on desktop and `>= 44px` on mobile/rep views, with visible `:focus-visible` rings and `prefers-reduced-motion` support.
