# Imported acrylic reference prices

The catalog seed in `reference-price-seed.js` was transcribed from the scanned PDF `30-4 مستهلك.pdf`.

- Source SHA-256: `53cdffc881633cff07f6ec1a7b19675c694c41590f85713a9a688ac0fc00c0d9`
- Price-list date: 2026-04-30
- Imported scope: acrylic sheet tables on pages 1–10, with 207 material entries.
- Each entry keeps the source list type, source page, sheet size, thickness, visible color/finish, listed sheet weight when present, and first/second/third grade reference prices.
- Prices are stored in EGP cents per full sheet. They are reference prices only. They do not set actual, weighted-average, or replacement inventory cost.
- Every imported material starts with stock `0`, minimum stock `0`, and no inventory movement.
- A printed `N/A` is represented as three null grade prices; unknown tax treatment remains null.

Page counts: 1: 27, 2: 25, 3: 26, 4: 24, 5: 22, 6: 27, 7: 12, 8: 11, 9: 22, 10: 11.

Pages 11–12 were not imported into this three-grade sheet-price structure: their tables use profile/length pricing and manufacturer/consumer price columns, so treating those columns as sheet grades would change their meaning. They need a separate extraction and price-unit design.

The source is a scan. The seed preserves only entries whose row association and three price columns were visually readable. Review the PDF source before treating the old reference list as current market pricing.
