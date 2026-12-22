---
title: Sivants Studio
description: Reference for the built-in image, video, and icon generation studio.
---

## Sivants Studio (formerly Image Studio)

Titlebar workspace switcher → **Sivants Studio** (formerly called Image Studio; its own full-canvas workspace, with Image, Video, Icon Gen, and World tabs). Built-in image, video, and icon generation: Image Mode for exploration, Icon Gen for the batch app-icon pipeline (→ Pick Winners → Send to Apollo), and Video Mode (Kling, Veo, Wan). Uses fal.ai (`FAL_KEY`) and Recraft (`RECRAFT_API_KEY`); BYOK bypasses credits.

**MCP tools:** about 45 `is_*` tools — generation and editing (`is_generate_image`, `is_generate_video`, `is_generate_preview`, `is_editor_inpaint`, `is_editor_outpaint`, `is_editor_kontext_edit`, `is_editor_restore_photo`, `is_upscale_image`, `is_refine_image`, `is_remove_background`), world and skybox generation (`is_world_gen_start`, `is_skybox_generate`, `is_list_worlds`, `is_delete_world`), characters (`is_create_character`, `is_update_character`, `is_character_list`, `is_character_get`, `is_delete_character`), icon batching (`is_generate_icon_batch`, `is_save_icon_session`, `is_list_icon_sessions`, `is_set_active_icon_session`, `is_delete_icon_generation`, `is_cancel_icon_generation`), passes and projects (`is_save_pass_metadata`, `is_get_pass`, `is_list_passes`, `is_delete_pass`, `is_save_projects`, `is_list_projects`, `is_save_winners`), credits and pricing (`is_get_balance`, `is_topup_credits`, `is_get_transactions`, `is_get_img_pricing`, `is_get_video_pricing`), and status (`is_health`, `is_get_settings`, `is_get_provider_status`, `is_get_provider_modes`, `is_cancel_generation`, `is_list_videos`); legacy `orbit_image_generate`, `orbit_image_models`.
**Deep dive:** `context/core/apollo-is-integration.md`.
