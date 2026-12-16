# Neon Llama Garage — Agent & Architecture Rules

## Project Isolation Guardrail
- Keep **Casting Command** and **Neon Llama Garage** strictly isolated.
- No shared secrets, spreadsheets, or `Pike's 13` data may cross project boundaries.

## Casting Command → Studio Brick Shop Card Auto-Sync Contract
- **Catalog Source**: `MATTEL_BRICK_SHOP_CATALOG` in `studio/index.html` defines the deterministic Mattel Brick Shop castings (`id`, `model`, `scale`, `series`, `defaultTheme`, `defaultSerial`).
- **Key Normalization**: `nlgNormalizeCastingKey(model)` normalizes casting names (lowercase, strips quotes/apostrophes, collapses non-alphanumeric characters) so existing entries are never duplicated or overwritten.
- **Missing-Card Seeder**: `nlgSeedMissingBrickShopCards({ silent = false })` and `nlgSyncCastingCommandToStudio({ sourceItems = null, silent = true })`:
  - Read existing `workshopBatches` (`localStorage['neon_llama_workshop_fleet_v8']`) and custom card designs (`localStorage['neon_llama_card_builder_v1']`).
  - Deduplicate incoming items against existing normalized model keys and batch IDs.
  - Seed any missing Brick Shop castings with Front + Rear 300 DPI layout metadata (`1950x2700`), `cardMode: 'card_only'`, `fullCustom: true`, and `source: 'casting_command_brick_shop'`.
  - Persist updates to `localStorage` (`neon_llama_workshop_fleet_v8`, `neon_llama_card_builder_v1`, and `nlg_card_layers_v1_<id>`) and refresh visible batch/card counts.
- **Lifecycle Hooks**:
  - `initBatches()` calls `nlgSyncCastingCommandToStudio({ silent: true })` on startup after loading `workshopBatches`.
  - `openCardBuilderStandalone()` and `nlgSetStartMode('existing')` call `nlgSyncCastingCommandToStudio({ silent: true })` before populating `#cbExistingSelect`.

## eBay Card-Only Card-Back Fallback & Guardrail (`v3.26.2`)
- **Studio (`studio/index.html`)**:
  - `nlgOpenPkgDeployModal(batchId, 'card')` prioritizes `['IMG_CARD_F', 'IMG_CARD_R', 'IMG_CTX_1', 'IMG_CTX_2', 'IMG_GROUP_SHOT', 'IMG_PKG_F_CARD_ONLY']`. When `IMG_CARD_R` is missing, it automatically falls back to `['PKG_PRINT_R', 'IMG_PKG_R', 'PKG_MASTER_R']` and inserts the first match (`checked: true`) immediately after `IMG_CARD_F`.
  - The `#detailHeroFilmstrip` fallback scan auto-checks Card-Only assets matching `/(card\s*rear|card\s*back|img_card|img_pkg_r|pkg_print_r|pkg_master_r|img_ctx)/i`.
  - `#pkgDeployCardBackWarning` dynamically displays an amber warning whenever `target === 'card'` has fewer than 2 photos checked or no rear/back slot checked.
- **Worker (`worker/src/index.js`)**:
  - `/api/deploy/publish-package-drop` enables `cardBackFallback: true` in `collectR2()` for `target === "card" || target === "both"`: when `body.imageUrls` is omitted or has only 1 image, it checks `IMG_CARD_R` and falls back to `['PKG_PRINT_R', 'IMG_PKG_R', 'PKG_MASTER_R']` before `ensureR2Urls()` / `ensureEbayEpsUrls()`.

