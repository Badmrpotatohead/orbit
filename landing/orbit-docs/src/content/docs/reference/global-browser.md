---
title: Global Browser
description: Reference for Orbit's embedded global browser, the Qubic demo launcher, and the Planetarium studio star-map.
---

## Overview

Left sidebar → **Browser**. Orbit includes an embedded web browser that runs inside the dashboard window, giving you a persistent browser session without leaving Orbit. This is distinct from the per-project Preview tab, which shows local dev server output; the global browser is a general-purpose browser for any URL.

## Navigation controls

The browser toolbar provides standard navigation: back, forward, reload, and an address bar for direct URL entry. Tab navigation lets you keep multiple pages open simultaneously and switch between them without losing state.

## External open

Any page loaded in the global browser can be opened in the system's default external browser via the external-open control in the toolbar. This is useful when a page requires native browser features that the embedded view does not support.

## Crash reload handling

If the embedded browser renderer crashes, Orbit detects the failure and shows a reload control rather than leaving a blank panel. Clicking reload restarts that browser session without requiring a full Orbit restart.

## Data clearing

A data-clear action lets you wipe browsing data (cache, cookies, storage) accumulated in the embedded browser session, accessible from the browser toolbar.

## Qubic demo/game launcher

Left sidebar → **Qubic**; also part of the guided onboarding flow. Orbit bundles a Qubic demo/game launcher: launch it in your default browser, share or download the built package, and remove it from Tools if you don't want it taking up sidebar space. Icons generated in Sivants Studio or handed off from Apollo can be applied straight to a Qubic build. When you're viewing Qubic inside the [global browser](#overview) itself, Orbit adds a download affordance so you can save the package without switching to Tools.

Installation is gated behind an explicit creation step (Apollo's internal `qubic_create` action) rather than installing eagerly during onboarding, and the guided-onboarding path now walks Qubic creation as a two-input flow with curated world matching, drawing on a 58-world hero library.

**MCP tools:** none.

## Planetarium

Center mode panel → **Planetarium**, and the standalone `/planetarium/` route. A star-map view of your studio, served from inside Orbit. In ORBIT mode it pulls a live studio scan from the auth-gated `/studio-map` endpoint (localhost/token only, whitelisted display fields); if that fetch fails, it falls back to baked example data and shows a **LIVE** or **EXAMPLE** indicator so a stale render is never mistaken for the current state. Opening Planetarium preserves full-screen mode until you exit.

**MCP tools:** none.
