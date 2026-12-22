---
name: orbit-studio
description: Generate or edit assets through Sivants Studio with a price and credit balance check plus explicit approval for each generation.
---

# Sivants Studio

Settle the deliverable, required quality, references, output location, and number of results. Use the Studio tools for Studio work and choose the cheapest model that meets the request.

## Price and approve every generation

1. Before **each** generation or asset-processing call, fetch the applicable rate with `is_get_img_pricing` for image operations or `is_get_video_pricing` for video, and fetch the current balance with `is_get_balance`. For character, scene, or world workflows involving generation, check the applicable rates for every stage. If a stage has no verified price, stop before that stage.
2. Show the user the model, operation, quantity, total price with units, and current balance in chat. Wait for an explicit OK to that specific call. Stop if pricing or balance is unavailable, or the balance is insufficient. Quote any new price or changed scope and obtain a new OK. Each additional generation, variation, retry that could incur another charge, or follow-on stage requires its own check and approval. An Orbit dashboard spend approval does not replace chat approval.
3. Use `is_generate_image` for images, `is_editor_kontext_edit` for edits, `is_upscale_image` for upscales, `is_remove_background` for cutouts, `is_generate_video` for video, and `is_world_gen_start` for worlds. Use `is_create_character` to register existing character references and `is_scene_create` to create a saved scene document. These organizing actions do not generate assets. For a pending job, read its status through the available Studio workflow before attempting another paid call.

Return the output paths or job state, the model used, and the confirmed cost and units. Use `is_get_transactions` to reconcile charges when needed. If the actual charge is pending or unavailable, label the earlier quote as an estimate and say when the charge can be checked.
