---
name: orbit-security
description: Review Orbit Security audits and findings, plan defensive fixes, and track verification and credential rotation with explicit operator approval.
---

# Orbit Security

Use this workflow for defensive audits of registered Orbit projects. Confirm the project and scope with the user when unclear. Security MCP tools require an operator session. Keep credentials and raw secret evidence out of chat, plans, and reports.

## Audit and review

1. Check scanner availability with `orbit_security_readiness`. For a requested working-tree audit, use `orbit_security_audit_start` with `projects` and `profile: standard`. Use `orbit_security_audit_results` with the run ID to review the result and its coverage gaps. For an existing audit, start from its results.
2. Read important findings with `orbit_security_finding`. Explain the severity, affected project and component, what the masked evidence shows, and what remains uncertain. Use `orbit_security_checklist`, `orbit_security_trends`, `orbit_security_schedules`, `orbit_security_cost_watch`, or `orbit_security_evidence_export` when the user asks for those views.
3. Discuss triage with the user before recording it with `orbit_security_finding_triage`. Explain whether the finding looks like a real issue, accepted risk, or deferral and why. Get a separate explicit yes in chat before enabling suppression of future matches.

## Preview, approval, and verification

1. Build a plan from a finished audit with `orbit_security_plan_create` and review it with `orbit_security_plan`. For a single finding use `orbit_security_fix_preview`. For an authorized campaign, use `orbit_security_plan_start` and preview each code step with `orbit_security_plan_step_preview`. Starting a campaign grants no step approval.
2. Show the exact proposed change, affected files, risk, and verification plan. For **each** fix or plan step, wait for an explicit yes in this chat identifying that preview before applying a fix by any route or advancing its approval. The user must also approve the exact preview in Orbit desktop. Only then use `orbit_security_fix_approve` or `orbit_security_plan_step_approve` with the unchanged `previewHash` supplied as `preview_hash`. Approval is specific to one preview. If it changes or expires, show the new preview and obtain both approvals again.
3. Once the approved fix lands, run the targeted re-scan via `orbit_security_finding_verify` or `orbit_security_plan_step_verify`. Read its result before reporting verification. Keep pending or inconclusive results visible.
4. For a credential finding, have the user revoke or rotate the credential with the provider. After verification, wait for the user's explicit yes in this chat confirming the specific credential was rotated or revoked. Then use `orbit_security_finding_confirm_rotation` or `orbit_security_plan_step_confirm_rotation` to request their dashboard confirmation. Only the user can attest to rotation.

Report findings in plain language by severity, with the next decision, verification result, and any outstanding rotation.
