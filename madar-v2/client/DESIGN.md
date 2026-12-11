# MADAR Admin UI

## Design intent
MADAR is an Arabic, right-to-left operations ERP. The admin workspace uses a compact module sidebar on desktop and a short bottom navigation on mobile. Pages keep their existing routes, controls, data wiring, and workflows.

The visual language is graphite, silver, and white. Dark mode is the default; light mode keeps a charcoal sidebar and a bright work surface. Color is reserved for data states such as success, warning, and danger. The bespoke MADAR mark is a silver M monogram crossed by one orbital path and a directional point; pair it with the Arabic name and MADAR wordmark. Keep it distinct from the previous green-and-gold seal and generic four-way compass symbols.

## Type and layout
- IBM Plex Sans Arabic is the primary interface font, with Cairo and system fallbacks.
- Arabic text uses a 15px body baseline, 12px minimum labels, and a line-height that avoids clipping.
- Numeric data uses lining and tabular figures for aligned columns.
- Layout uses a 4px spacing rhythm, clear page titles, restrained panels, and RTL logical properties.
- Keyboard focus stays visible; reduced-motion preferences are respected.

## Theme tokens
`src/styles/tokens.css` owns shared variables and `src/styles/app-redesign.css` maps the admin shell, pages, and responsive navigation to the approved neutral palette. Keep semantic state tokens distinct from the neutral brand colors.
