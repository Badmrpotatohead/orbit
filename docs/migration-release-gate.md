# Migration-aware release gate

Orbit can hold a committed run before integration when the candidate changes a project-declared production migration. The gate is opt-in per project. A project with no `migrationRelease` policy, or with `enabled: false`, follows the existing integration and publication lifecycle without running or mutating migrations.

## Project configuration

Add `migrationRelease` to the project's entry in Orbit's project configuration. Commands are argv arrays and run directly without a shell. Orbit does not infer migration paths, commands, targets, or credentials.

```json
{
  "projects": {
    "store": {
      "path": "/registered/path/to/store",
      "migrationRelease": {
        "enabled": true,
        "paths": ["db/migrations/**/*.sql"],
        "target": {
          "id": "store-production",
          "verify": {
            "argv": ["npm", "run", "db:migrate:status", "--", "--json"],
            "format": "json",
            "targetField": "target",
            "expect": { "equals": "store-production" }
          }
        },
        "commands": {
          "status": {
            "argv": ["npm", "run", "db:migrate:status", "--", "--json"],
            "format": "json",
            "targetField": "target",
            "appliedField": "appliedMigrations"
          },
          "apply": {
            "argv": ["npm", "run", "db:migrate", "--", "{{migration}}"]
          },
          "schemaVerify": {
            "argv": ["npm", "run", "db:schema-drift:check"]
          },
          "deploymentVerify": {
            "argv": ["npm", "run", "db:deployment:verify"]
          }
        },
        "application": { "mode": "automatic" },
        "safety": {
          "default": "reversible",
          "rules": [
            {
              "glob": "db/migrations/destructive/*.sql",
              "classification": "destructive"
            }
          ]
        },
        "credentials": {
          "requiredEnv": ["STORE_DATABASE_URL"]
        },
        "environment": {
          "variables": { "NODE_ENV": "production" }
        }
      }
    }
  }
}
```

The Store entry above is the first regression policy and uses its sanctioned `db:migrate` command family plus its production schema-drift check. Keep the argv values aligned with the scripts actually committed by Store; if any command or output contract changes, update the project policy before releasing a migration.

Contract requirements:

- `enabled` must explicitly be `true` or `false`.
- `paths` contains repository-relative paths or globs. A candidate is gated only when its base-to-candidate diff matches one of them.
- `target.id` names the intended production target. `target.verify` must return JSON and an exact configured expectation must positively identify it.
- `commands.status` returns JSON containing the same target identity and an array of applied migration paths. Paths or basenames may be returned.
- `commands.apply` must contain `{{migration}}`. Orbit substitutes exactly one reviewed candidate path and invokes it once per migration in lexical order.
- `commands.schemaVerify` preserves the application's schema/prebuild compatibility guard. Orbit's release gate supplements that guard; it does not replace or remove it.
- `application.mode` is `automatic` or `approval`.
- `safety.default` classifies every migration as `reversible`, `operator_approval`, `destructive`, or `irreversible`. Rules override the default by glob. The last three classifications always require explicit operator approval, even when application mode is automatic.
- `credentials.requiredEnv` lists secret environment variable names. Secret values must stay in the existing environment/secret provider and must never be placed in project configuration. `environment.variables` is only for non-secret fixed values.
- Optional `commands.deploymentVerify` runs only after integration and publication. Its failure is reported as deployment verification failure; Orbit does not claim the release shipped.

All command working directories must remain inside the registered project root. Shell command strings, absolute working directories, and parent-directory traversal are rejected.

## Lifecycle and retry behavior

The durable lifecycle is:

1. `migration_detected`: the base-to-candidate diff contains one or more declared migration paths.
2. `waiting_for_approval`: application mode or safety classification requires an operator decision. No configured command has run yet.
3. `verifying_target`: the target verification command must identify the configured production target exactly.
4. `checking_status`: Orbit reads current applied migrations and recognizes work already completed by an earlier attempt.
5. `applying_migration`: unapplied candidate migrations are passed individually to the sanctioned apply command in lexical path order. Each successful file is durably recorded before the next begins.
6. `verifying_schema`: status is read again, every candidate must be reported applied, and the configured schema/prebuild check must pass.
7. `safe_to_integrate`: only now can the serialized integration transaction advance the protected branch and publication begin.
8. `blocked`: policy, credentials, target, status, apply, or schema verification failed. Queue and Run Details show the failed step, whether action is required, and the safe retry.
9. `deployment_verification_failed`: integration/publication succeeded, but the optional post-publication verification did not. This is separate from pre-integration safety and is never presented as shipped.

The gate row is keyed by queue row and candidate identity. A retry with the same base, candidate, and policy hash reuses approval and applied-migration evidence. Status remains authoritative: a migration already present on the target is skipped safely. A changed candidate, base, or policy starts a new review identity.

## Failure and secrecy rules

A configured migration candidate fails closed when the policy is invalid, credentials are absent, the target is ambiguous, a command fails, status still reports drift, or schema compatibility fails. The run commit and branch remain preserved. Needs You contains one deduplicated decision for that queue row.

Orbit passes only a small process environment plus the explicitly named credential variables and non-secret fixed variables. It stores the command phase and success/failure fact, migration paths, target ID, and timestamps; raw command output and command environment values are not durable metadata. In-memory output is bounded and redacted before it can contribute to a result message.
