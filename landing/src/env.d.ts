/// <reference types="astro/client" />

interface Window {
  posthog?: import('posthog-js').PostHog;
}

interface ImportMetaEnv {
  /** Origin of the deployed demo bundle (scripts/build-demo.mjs), e.g. https://demo.orbitdev.app/. Empty = /demo shows a placeholder. */
  readonly PUBLIC_DEMO_URL?: string;
}
