# Security test toolchain lock

Pinned Semgrep and pip-audit with their transitive dependencies. The same
catalog and locks drive Security's user-managed tools and the reproducible test
toolchain; there is no separate runtime version source.

## Pin

- Semgrep `1.177.0`
- pip-audit `2.9.0`
- Compatible Python `3.10`–`3.13` (a combination is only claimed after `setup:security-tests` then `npm run test:security` on that OS/arch/Python)

## Generate

From the repository root, with `uv` on PATH:

```
uv pip compile --universal --generate-hashes --python-version 3.10 --output-file security-tools/semgrep.lock.txt security-tools/semgrep.in
uv pip compile --universal --generate-hashes --python-version 3.10 --output-file security-tools/pip-audit.lock.txt security-tools/pip-audit.in
```

`--universal` keeps platform-specific wheels and environment markers so the same lock can install on Windows, macOS, and Linux. `--generate-hashes` pins every transitive requirement.

## Verify

```
node scripts/provision-security-test-tools.mjs --verify-lock
```

This fails if any requirement is unpinned or missing a `sha256` hash, or if the selected tool's catalog pin is absent.

## Install for Security tests

```
npm run setup:security-tests
```

Installs into `.orbit/tmp/security-tools/<tool>/<version>/` with `python -m pip install --require-hashes --no-deps -r <lock>`. On Windows the provisioner and resolver spawn `python.exe` or `py.exe` with `shell: false` — never `.cmd` or `.bat`.
