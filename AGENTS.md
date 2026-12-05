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
