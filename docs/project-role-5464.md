# Orbit Prompt #5464 — Build-only project role

Use a build-only project when this machine needs a checkout for dispatch or release builds but is not the project's authoring node.

## Enable it

Open the project in Orbit, choose **Settings → Automation**, and enable **Build-only (this machine builds it but doesn't manage it)**. The same choice is available in both local and cross-node project import flows.

The canonical config value is:

```json
{
  "projects": {
    "orbit": {
      "role": "build-only"
    }
  }
}
```

Switch the toggle off, or set the role to `owned`, to restore normal management. Existing projects without a role remain owned.

## Behavior

A build-only project remains visible to dispatch/release build routing and may be fetched or reset by build freshness workflows. Orbit does not allocate local prompt numbers, accept normal queued prompts, launch authoring agents, ingest audits, write completion logs/projections, run drift or finalizer repair, scaffold management files, or create/push commits for it on this node.
