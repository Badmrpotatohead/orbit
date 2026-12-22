"""Phase 3 cleanup script — collapses all shadow/legacy branching in server.js.
Run from project root: python3 scripts/phase3-cleanup.py
"""

with open('src/server.js', 'r', encoding='utf-8') as f:
    content = f.read()

errors = []
applied = []

def replace_once(label, old, new, c):
    count = c.count(old)
    if count != 1:
        errors.append(f'{label}: expected 1 match, got {count}')
        return c
    applied.append(label)
    return c.replace(old, new)

def replace_all_occurrences(label, old, new, c):
    count = c.count(old)
    if count == 0:
        errors.append(f'{label}: expected >=1 match, got 0')
        return c
    applied.append(f'{label}({count}x)')
    return c.replace(old, new)

# =============================================================================
# 1. Rename function definition
# =============================================================================
content = replace_once('rename-fn',
    "  function autoAppendCompletionEntry(slug, promptContent, status, sessionResult, runner = 'claude', model = null, queueRowId = null, options = {}) {",
    "  function _appendCompletionEntry(slug, promptContent, status, sessionResult, runner = 'claude', model = null, queueRowId = null, options = {}) {",
    content)

# =============================================================================
# 2. All ctx `appendCompletionEntry: autoAppendCompletionEntry,` (10 instances)
# =============================================================================
content = replace_all_occurrences('ctx-appendCompletionEntry-refs',
    'appendCompletionEntry: autoAppendCompletionEntry,',
    'appendCompletionEntry: _appendCompletionEntry,',
    content)

# =============================================================================
# 3. Reconcile path (reconcileCompletionLog) — collapse _rcLegacy + branch
# =============================================================================
content = replace_once('reconcile',
    "          const _rcLegacy = () => autoAppendCompletionEntry(\n"
    "            slug, row.content, row.status, '',\n"
    "            row.runner || 'claude', row.model || null, row.id,\n"
    "            { promptNumber: label, completionLogClaimed: true },\n"
    "          );\n"
    "          // #3069 Group G: in result-file mode the re-finalize routes through\n"
    "          // finalizeRun (reads the row's result file, derives the verdict once). If no\n"
    "          // result file exists for this terminal row (legacy run, OOM, power loss), the\n"
    "          // legacy re-append still restores the entry — reconciliation must never leave\n"
    "          // a terminal-without-entry row unrestored. In legacy/shadow mode the path is\n"
    "          // unchanged (observeFinalizeReconciliation below is the shadow parity pass).\n"
    "          if (FINALIZE_MODE === 'result-file') {\n"
    "            const _rcProjectRoot = project.path;\n"
    "            const _rcPath = _resultFilePathForRow(_rcProjectRoot, row.id);\n"
    "            const _rcCtx = {\n"
    "              slug,\n"
    "              projectRoot: _rcProjectRoot,\n"
    "              row: { ...row, runner: row.runner || 'claude', model: row.model || null },\n"
    "              ...(_arbitrationCallbacks(slug, _rcProjectRoot, label)),\n"
    "              log,\n"
    "              appendCompletionEntry: _appendCompletionEntry,\n"
    "            };\n"
    "            finalizeRun(row.id, _rcPath, _rcCtx)\n"
    "              .then(_r => { if (_r?.source === 'legacy') _rcLegacy(); })\n"
    "              .catch(_e => { log(`[reconcile] ${slug}: finalizeRun failed for #${label} — ${_e?.message || _e}`); _rcLegacy(); });\n"
    "          } else {\n"
    "            _rcLegacy();\n"
    "          }",
    "          const _rcCtx = {\n"
    "            slug,\n"
    "            projectRoot: project.path,\n"
    "            row: { ...row, runner: row.runner || 'claude', model: row.model || null },\n"
    "            ...(_arbitrationCallbacks(slug, project.path, label)),\n"
    "            log,\n"
    "            appendCompletionEntry: _appendCompletionEntry,\n"
    "          };\n"
    "          finalizeRun(row.id, _resultFilePathForRow(project.path, row.id), _rcCtx)\n"
    "            .catch(_e => { log(`[reconcile] ${slug}: finalizeRun failed for #${label} — ${_e?.message || _e}`); });",
    content)

# =============================================================================
# 4. Spawn-failure path (agent exited non-zero before producing report)
# =============================================================================
content = replace_once('spawn-failure',
    "                      const _rf3Mode = FINALIZE_MODE;\n"
    "                      const _rf3ProjectRoot = config.projects[_row.project]?.path || cwd;\n"
    "                      const _rf3Path = _resultFilePathForRow(_rf3ProjectRoot, queueRowId);\n"
    "                      const _rf3Ctx = {\n"
    "                        slug: _row.project,\n"
    "                        projectRoot: _rf3ProjectRoot,\n"
    "                        row: { ..._row, runner: agentLabel, model: null },\n"
    "                        ...(_arbitrationCallbacks(_row.project, _rf3ProjectRoot, _pn)),\n"
    "                        log,\n"
    "                        appendCompletionEntry: _appendCompletionEntry,\n"
    "                      };\n"
    "                      if (_rf3Mode === 'result-file') {\n"
    "                        await finalizeRun(queueRowId, _rf3Path, _rf3Ctx);\n"
    "                      } else if (_rf3Mode === 'shadow') {\n"
    "                        const _legacyStatus = 'failed';\n"
    "                        autoAppendCompletionEntry(_row.project, _row.content, 'failed', _failMsg, agentLabel, null, queueRowId, { promptNumber: _pn });\n"
    "                        _logFinalizeShadowVerdict(queueRowId, _rf3Path, _rf3Ctx, _legacyStatus);\n"
    "                      } else {\n"
    "                        autoAppendCompletionEntry(_row.project, _row.content, 'failed', _failMsg, agentLabel, null, queueRowId, { promptNumber: _pn });\n"
    "                      }",
    "                      const _rf3ProjectRoot = config.projects[_row.project]?.path || cwd;\n"
    "                      const _rf3Ctx = {\n"
    "                        slug: _row.project,\n"
    "                        projectRoot: _rf3ProjectRoot,\n"
    "                        row: { ..._row, runner: agentLabel, model: null },\n"
    "                        ...(_arbitrationCallbacks(_row.project, _rf3ProjectRoot, _pn)),\n"
    "                        log,\n"
    "                        appendCompletionEntry: _appendCompletionEntry,\n"
    "                      };\n"
    "                      await finalizeRun(queueRowId, _resultFilePathForRow(_rf3ProjectRoot, queueRowId), _rf3Ctx);",
    content)

# =============================================================================
# 5. Terminal-failure path (writeTerminalFailureCompletionEntry)
# =============================================================================
content = replace_once('terminal-failure',
    "      const _rf3Mode = FINALIZE_MODE;\n"
    "      const _rf3ProjectRoot = config.projects[entry.slug]?.path || null;\n"
    "      const _rf3Path = _resultFilePathForRow(_rf3ProjectRoot, entry.queueRowId);\n"
    "      const _rf3Ctx = {\n"
    "        slug: entry.slug,\n"
    "        projectRoot: _rf3ProjectRoot,\n"
    "        row: { ...row, content: promptContent, runner: entry.runner || 'queue-runner', model: entry.resolvedModel || null },\n"
    "        ...(_arbitrationCallbacks(entry.slug, _rf3ProjectRoot, promptNumberFromRow(row))),\n"
    "        log,\n"
    "        appendCompletionEntry: _appendCompletionEntry,\n"
    "      };\n"
    "      if (_rf3Mode === 'result-file') {\n"
    "        finalizeRun(entry.queueRowId, _rf3Path, _rf3Ctx)\n"
    "          .catch(err => log(`[finalizeRun] ${entry.slug}: terminal failure result-file finalize failed for queueRow=${entry.queueRowId} - ${err?.message || err}`));\n"
    "      } else if (_rf3Mode === 'shadow') {\n"
    "        const _legacyStatus = status;\n"
    "        autoAppendCompletionEntry(\n"
    "          entry.slug,\n"
    "          promptContent,\n"
    "          status,\n"
    "          reason || 'Queue run ended without terminal success.',\n"
    "          entry.runner || 'queue-runner',\n"
    "          entry.resolvedModel || null,\n"
    "          entry.queueRowId,\n"
    "          { promptNumber: row?.prompt_number, completionLogClaimed: true, killedByMonitor: true },\n"
    "        );\n"
    "        _logFinalizeShadowVerdict(entry.queueRowId, _rf3Path, _rf3Ctx, _legacyStatus);\n"
    "      } else {\n"
    "        autoAppendCompletionEntry(\n"
    "          entry.slug,\n"
    "          promptContent,\n"
    "          status,\n"
    "          reason || 'Queue run ended without terminal success.',\n"
    "          entry.runner || 'queue-runner',\n"
    "          entry.resolvedModel || null,\n"
    "          entry.queueRowId,\n"
    "          { promptNumber: row?.prompt_number, completionLogClaimed: true, killedByMonitor: true },\n"
    "        );\n"
    "      }",
    "      const _rf3ProjectRoot = config.projects[entry.slug]?.path || null;\n"
    "      const _rf3Ctx = {\n"
    "        slug: entry.slug,\n"
    "        projectRoot: _rf3ProjectRoot,\n"
    "        row: { ...row, content: promptContent, runner: entry.runner || 'queue-runner', model: entry.resolvedModel || null },\n"
    "        ...(_arbitrationCallbacks(entry.slug, _rf3ProjectRoot, promptNumberFromRow(row))),\n"
    "        log,\n"
    "        appendCompletionEntry: _appendCompletionEntry,\n"
    "      };\n"
    "      finalizeRun(entry.queueRowId, _resultFilePathForRow(_rf3ProjectRoot, entry.queueRowId), _rf3Ctx)\n"
    "        .catch(err => log(`[finalizeRun] ${entry.slug}: terminal failure finalize failed for queueRow=${entry.queueRowId} - ${err?.message || err}`));",
    content)

# =============================================================================
# 6. Parked-PTY safety-net path
# =============================================================================
content = replace_once('parked-pty',
    "                const _rf3Mode = FINALIZE_MODE;\n"
    "                const _rf3ProjectRoot = _ptyProjForLog?.path || null;\n"
    "                const _rf3Path = _resultFilePathForRow(_rf3ProjectRoot, queueRowId);\n"
    "                const _rf3Ctx = {\n"
    "                  slug,\n"
    "                  projectRoot: _rf3ProjectRoot,\n"
    "                  row: { ...row, runner: e.runner || 'claude', model: e.resolvedModel || null },\n"
    "                  ...(_arbitrationCallbacks(slug, _rf3ProjectRoot, promptNumberFromRow(row))),\n"
    "                  log,\n"
    "                  appendCompletionEntry: _appendCompletionEntry,\n"
    "                };\n"
    "                if (_rf3Mode === 'result-file') {\n"
    "                  await finalizeRun(queueRowId, _rf3Path, _rf3Ctx);\n"
    "                } else if (_rf3Mode === 'shadow') {\n"
    "                  const _legacyStatus = _ptyStatus;\n"
    "                  autoAppendCompletionEntry(\n"
    "                    slug,\n"
    "                    row.content,\n"
    "                    _ptyStatus,\n"
    "                    _ptyNotes,\n"
    "                    e.runner || 'claude',\n"
    "                    e.resolvedModel || null,\n"
    "                    queueRowId,\n"
    "                    { promptNumber: _ptyPromptNumber },\n"
    "                  );\n"
    "                  _logFinalizeShadowVerdict(queueRowId, _rf3Path, _rf3Ctx, _legacyStatus);\n"
    "                } else {\n"
    "                  autoAppendCompletionEntry(\n"
    "                    slug,\n"
    "                    row.content,\n"
    "                    _ptyStatus,\n"
    "                    _ptyNotes,\n"
    "                    e.runner || 'claude',\n"
    "                    e.resolvedModel || null,\n"
    "                    queueRowId,\n"
    "                    { promptNumber: _ptyPromptNumber },\n"
    "                  );\n"
    "                }",
    "                const _rf3ProjectRoot = _ptyProjForLog?.path || null;\n"
    "                const _rf3Ctx = {\n"
    "                  slug,\n"
    "                  projectRoot: _rf3ProjectRoot,\n"
    "                  row: { ...row, runner: e.runner || 'claude', model: e.resolvedModel || null },\n"
    "                  ...(_arbitrationCallbacks(slug, _rf3ProjectRoot, promptNumberFromRow(row))),\n"
    "                  log,\n"
    "                  appendCompletionEntry: _appendCompletionEntry,\n"
    "                };\n"
    "                await finalizeRun(queueRowId, _resultFilePathForRow(_rf3ProjectRoot, queueRowId), _rf3Ctx);",
    content)

# =============================================================================
# 7. Apollo fallback runner
# =============================================================================
content = replace_once('apollo',
    "        const _rf3Mode = FINALIZE_MODE;\n"
    "        const _rf3Path = _resultFilePathForRow(projectPath, row.id);\n"
    "        const _rf3Ctx = {\n"
    "          slug,\n"
    "          projectRoot: projectPath,\n"
    "          row: { ...row, runner: 'apollo-fallback', model: 'gemini-3.1-flash-lite (Apollo fallback)' },\n"
    "          ...(_arbitrationCallbacks(slug, projectPath, promptNumberFromRow(row))),\n"
    "          log,\n"
    "          appendCompletionEntry: _appendCompletionEntry,\n"
    "        };\n"
    "        const _legacyAppend = () => autoAppendCompletionEntry(slug, row.content, 'completed', _apolloNotes, 'apollo-fallback', 'gemini-3.1-flash-lite (Apollo fallback)', row.id, {\n"
    "          promptNumber: row?.prompt_number,\n"
    "          commitConfirmed: !!(commitHash && commitHash !== 'N/A (no git)'),\n"
    "          commitHash,\n"
    "        });\n"
    "        if (_rf3Mode === 'result-file') {\n"
    "          const _r3 = await finalizeRun(row.id, _rf3Path, _rf3Ctx);\n"
    "          if (_r3?.source === 'legacy') _legacyAppend();\n"
    "        } else if (_rf3Mode === 'shadow') {\n"
    "          _legacyAppend();\n"
    "          _logFinalizeShadowVerdict(row.id, _rf3Path, _rf3Ctx, 'completed');\n"
    "        } else {\n"
    "          _legacyAppend();\n"
    "        }",
    "        const _rf3Ctx = {\n"
    "          slug,\n"
    "          projectRoot: projectPath,\n"
    "          row: { ...row, runner: 'apollo-fallback', model: 'gemini-3.1-flash-lite (Apollo fallback)' },\n"
    "          ...(_arbitrationCallbacks(slug, projectPath, promptNumberFromRow(row))),\n"
    "          log,\n"
    "          appendCompletionEntry: _appendCompletionEntry,\n"
    "        };\n"
    "        await finalizeRun(row.id, _resultFilePathForRow(projectPath, row.id), _rf3Ctx);",
    content)

# =============================================================================
# 8. Aider runner
# =============================================================================
content = replace_once('aider',
    "            const _rf3Mode = FINALIZE_MODE;\n"
    "            const _rf3Path = _resultFilePathForRow(projectPath, row.id);\n"
    "            const _rf3Ctx = {\n"
    "              slug,\n"
    "              projectRoot: projectPath,\n"
    "              row: { ...row, content: promptContent, runner: 'aider', model: `local/aider + ${model}` },\n"
    "              ...(_arbitrationCallbacks(slug, projectPath, promptNumberFromRow(row, promptContent))),\n"
    "              log,\n"
    "              appendCompletionEntry: _appendCompletionEntry,\n"
    "            };\n"
    "            const _legacyAppend = () => autoAppendCompletionEntry(slug, promptContent, 'completed', stdoutBuf.slice(-2000), 'aider', `local/aider + ${model}`, row.id, {\n"
    "              promptNumber: row?.prompt_number,\n"
    "              commitConfirmed: !!commitHash,\n"
    "              commitHash,\n"
    "            });\n"
    "            if (_rf3Mode === 'result-file') {\n"
    "              finalizeRun(row.id, _rf3Path, _rf3Ctx)\n"
    "                .then(_r3 => { if (_r3?.source === 'legacy') _legacyAppend(); })\n"
    "                .catch(_e3 => { log(`[finalizeRun] ${slug}: aider finalize failed for queueRow=${row.id} - ${_e3?.message || _e3}`); _legacyAppend(); });\n"
    "            } else if (_rf3Mode === 'shadow') {\n"
    "              _legacyAppend();\n"
    "              _logFinalizeShadowVerdict(row.id, _rf3Path, _rf3Ctx, 'completed');\n"
    "            } else {\n"
    "              _legacyAppend();\n"
    "            }",
    "            const _rf3Ctx = {\n"
    "              slug,\n"
    "              projectRoot: projectPath,\n"
    "              row: { ...row, content: promptContent, runner: 'aider', model: `local/aider + ${model}` },\n"
    "              ...(_arbitrationCallbacks(slug, projectPath, promptNumberFromRow(row, promptContent))),\n"
    "              log,\n"
    "              appendCompletionEntry: _appendCompletionEntry,\n"
    "            };\n"
    "            finalizeRun(row.id, _resultFilePathForRow(projectPath, row.id), _rf3Ctx)\n"
    "              .catch(_e3 => { log(`[finalizeRun] ${slug}: aider finalize failed for queueRow=${row.id} - ${_e3?.message || _e3}`); });",
    content)

# =============================================================================
# 9. Qubic / server-side merge runner
# =============================================================================
content = replace_once('qubic',
    "        const _rf3Mode = FINALIZE_MODE;\n"
    "        const _rf3Path = _resultFilePathForRow(projectPath, row.id);\n"
    "        const _rf3Ctx = {\n"
    "          slug,\n"
    "          projectRoot: projectPath,\n"
    "          row: { ...row, runner: 'qubic-themed-build', model: 'server-side merge (no LLM)' },\n"
    "          ...(_arbitrationCallbacks(slug, projectPath, promptNumberFromRow(row))),\n"
    "          log,\n"
    "          appendCompletionEntry: _appendCompletionEntry,\n"
    "        };\n"
    "        const _legacyAppend = () => autoAppendCompletionEntry(slug, row.content, 'completed', notes, 'qubic-themed-build', 'server-side merge (no LLM)', row.id, { promptNumber: row?.prompt_number });\n"
    "        if (_rf3Mode === 'result-file') {\n"
    "          const _r3 = await finalizeRun(row.id, _rf3Path, _rf3Ctx);\n"
    "          if (_r3?.source === 'legacy') _legacyAppend();\n"
    "        } else if (_rf3Mode === 'shadow') {\n"
    "          _legacyAppend();\n"
    "          _logFinalizeShadowVerdict(row.id, _rf3Path, _rf3Ctx, 'completed');\n"
    "        } else {\n"
    "          _legacyAppend();\n"
    "        }",
    "        const _rf3Ctx = {\n"
    "          slug,\n"
    "          projectRoot: projectPath,\n"
    "          row: { ...row, runner: 'qubic-themed-build', model: 'server-side merge (no LLM)' },\n"
    "          ...(_arbitrationCallbacks(slug, projectPath, promptNumberFromRow(row))),\n"
    "          log,\n"
    "          appendCompletionEntry: _appendCompletionEntry,\n"
    "        };\n"
    "        await finalizeRun(row.id, _resultFilePathForRow(projectPath, row.id), _rf3Ctx);",
    content)

# =============================================================================
# 10. Direct-parse / coordinator short-circuit runner
# =============================================================================
content = replace_once('direct-parse',
    "              const _rf3Mode = FINALIZE_MODE;\n"
    "              const _rf3Path = _resultFilePathForRow(projectRoot, row.id);\n"
    "              const _rf3Ctx = {\n"
    "                slug,\n"
    "                projectRoot,\n"
    "                row: { ...row, runner: 'direct-parse', model: effectiveModel || getClaudeSettingsModel() },\n"
    "                ...(_arbitrationCallbacks(slug, projectRoot, promptNumberFromRow(row))),\n"
    "                log,\n"
    "                appendCompletionEntry: _appendCompletionEntry,\n"
    "              };\n"
    "              const _legacyAppend = () => autoAppendCompletionEntry(slug, row.content, 'completed', null, 'direct-parse', effectiveModel || getClaudeSettingsModel(), row.id, { promptNumber: row?.prompt_number });\n"
    "              if (_rf3Mode === 'result-file') {\n"
    "                const _r3 = await finalizeRun(row.id, _rf3Path, _rf3Ctx);\n"
    "                if (_r3?.source === 'legacy') _legacyAppend();\n"
    "              } else if (_rf3Mode === 'shadow') {\n"
    "                _legacyAppend();\n"
    "                _logFinalizeShadowVerdict(row.id, _rf3Path, _rf3Ctx, 'completed');\n"
    "              } else {\n"
    "                _legacyAppend();\n"
    "              }",
    "              const _rf3Ctx = {\n"
    "                slug,\n"
    "                projectRoot,\n"
    "                row: { ...row, runner: 'direct-parse', model: effectiveModel || getClaudeSettingsModel() },\n"
    "                ...(_arbitrationCallbacks(slug, projectRoot, promptNumberFromRow(row))),\n"
    "                log,\n"
    "                appendCompletionEntry: _appendCompletionEntry,\n"
    "              };\n"
    "              await finalizeRun(row.id, _resultFilePathForRow(projectRoot, row.id), _rf3Ctx);",
    content)

# =============================================================================
# 11. API executor runner
# =============================================================================
content = replace_once('api-executor',
    "        const _rf3Ctx = {\n"
    "          slug,\n"
    "          projectRoot,\n"
    "          row: { ...row, runner: resolvedProvider, model: _apiModel },\n"
    "          ...(_arbitrationCallbacks(slug, projectRoot, promptNumberFromRow(row))),\n"
    "          log,\n"
    "          appendCompletionEntry: _appendCompletionEntry,\n"
    "        };\n"
    "        if (_rf3Mode === 'result-file') {\n"
    "          await finalizeRun(row.id, _rf3Path, _rf3Ctx);\n"
    "        } else if (_rf3Mode === 'shadow') {\n"
    "          const _legacyStatus = _apiStatus;\n"
    "          autoAppendCompletionEntry(slug, row.content, _apiStatus, _apiSummary, resolvedProvider, _apiModel, row.id, _apiCompletionOptions);\n"
    "          _logFinalizeShadowVerdict(row.id, _rf3Path, _rf3Ctx, _legacyStatus);\n"
    "        } else {\n"
    "          autoAppendCompletionEntry(slug, row.content, _apiStatus, _apiSummary, resolvedProvider, _apiModel, row.id, _apiCompletionOptions);\n"
    "        }",
    "        const _rf3Ctx = {\n"
    "          slug,\n"
    "          projectRoot,\n"
    "          row: { ...row, runner: resolvedProvider, model: _apiModel },\n"
    "          ...(_arbitrationCallbacks(slug, projectRoot, promptNumberFromRow(row))),\n"
    "          log,\n"
    "          appendCompletionEntry: _appendCompletionEntry,\n"
    "        };\n"
    "        await finalizeRun(row.id, _resultFilePathForRow(projectRoot, row.id), _rf3Ctx);",
    content)

# The api-executor site has _rf3Mode/_rf3Path declared earlier; clean those up too
content = replace_once('api-executor-rf3vars',
    "        const _rf3Mode = FINALIZE_MODE;\n"
    "        const _rf3Path = _resultFilePathForRow(projectRoot, row.id);\n"
    "        const _rf3Ctx = {\n"
    "          slug,\n"
    "          projectRoot,\n"
    "          row: { ...row, runner: resolvedProvider, model: _apiModel },",
    "        const _rf3Ctx = {\n"
    "          slug,\n"
    "          projectRoot,\n"
    "          row: { ...row, runner: resolvedProvider, model: _apiModel },",
    content)

# =============================================================================
# 12. Claude-code runner (main completion path)
# =============================================================================
content = replace_once('claude-code-main',
    "                const _rf3Mode = FINALIZE_MODE;\n"
    "                const _rf3Path = _resultFilePathForRow(projectRoot, row.id);\n"
    "                const _rf3Ctx = {\n"
    "                  slug,\n"
    "                  projectRoot,\n"
    "                  row: { ...row, runner, model: completionModel },\n"
    "                  ...(_arbitrationCallbacks(slug, projectRoot, promptNumberFromRow(row))),\n"
    "                  log,\n"
    "                  appendCompletionEntry: _appendCompletionEntry,\n"
    "                };\n"
    "                if (_rf3Mode === 'result-file') {\n"
    "                  const _r3Result = await finalizeRun(row.id, _rf3Path, _rf3Ctx);\n"
    "                  _completionAppendOk = !_r3Result.skipped;\n"
    "                } else if (_rf3Mode === 'shadow') {\n"
    "                  const _legacyStatus = _completionLogStatus;\n"
    "                  _completionAppendOk = autoAppendCompletionEntry(slug, row.content, _completionLogStatus, _completionLogNotes, runner, completionModel, row.id, _completionAppendOptions);\n"
    "                  _logFinalizeShadowVerdict(row.id, _rf3Path, _rf3Ctx, _legacyStatus);\n"
    "                } else {\n"
    "                  _completionAppendOk = autoAppendCompletionEntry(slug, row.content, _completionLogStatus, _completionLogNotes, runner, completionModel, row.id, _completionAppendOptions);\n"
    "                }",
    "                const _rf3Ctx = {\n"
    "                  slug,\n"
    "                  projectRoot,\n"
    "                  row: { ...row, runner, model: completionModel },\n"
    "                  ...(_arbitrationCallbacks(slug, projectRoot, promptNumberFromRow(row))),\n"
    "                  log,\n"
    "                  appendCompletionEntry: _appendCompletionEntry,\n"
    "                };\n"
    "                const _r3Result = await finalizeRun(row.id, _resultFilePathForRow(projectRoot, row.id), _rf3Ctx);\n"
    "                _completionAppendOk = !_r3Result.skipped;",
    content)

# =============================================================================
# 13. Delete _logFinalizeShadowVerdict function definition
# =============================================================================
content = replace_once('del-shadow-verdict-fn',
    "  function _logFinalizeShadowVerdict(queueRowId, resultFilePath, ctx, legacyStatus) {\n"
    "    computeFinalizeRunVerdict(queueRowId, resultFilePath, ctx).then(r => {\n"
    "      const resultStatus = r.status || (r.source === 'legacy' ? 'legacy-no-result-file' : 'unknown');\n"
    "      log(`[finalize-shadow] verdict row=${queueRowId} source=${r.source} result-file=${resultStatus} legacy=${legacyStatus}`);\n"
    "      if (r.source === 'result-file' && r.status !== legacyStatus) {\n"
    "        log(`[finalize-shadow] DIVERGE row=${queueRowId} legacy=${legacyStatus} result-file=${r.status}`);\n"
    "      }\n"
    "    }).catch(err => {\n"
    "      log(`[finalize-shadow] verdict row=${queueRowId} source=error result-file=error legacy=${legacyStatus}`);\n"
    "      log(`[finalize-shadow] error row=${queueRowId}: ${err?.message || err}`);\n"
    "    });\n"
    "  }\n",
    "",
    content)

# =============================================================================
# 14. Remove export of autoAppendCompletionEntry from mountQueueRoutes call
# =============================================================================
content = replace_once('remove-export',
    "    autoAppendCompletionEntry, isPromptShipped,",
    "    isPromptShipped,",
    content)

# =============================================================================
# 15. Remove test exposure
# =============================================================================
content = replace_once('remove-test-exposure',
    "  app._autoAppendCompletionEntryForTests = autoAppendCompletionEntry;\n",
    "",
    content)

# =============================================================================
# 16. Remove comment on line 7404 that references autoAppendCompletionEntry
# (Not required by spec but keeps grep clean)
# =============================================================================
content = replace_once('comment-7404',
    "  // Sync (spawnSync) because autoAppendCompletionEntry is synchronous.\n",
    "  // Sync (spawnSync) because _appendCompletionEntry is synchronous.\n",
    content)

# =============================================================================
# 17. Update remaining comments referencing autoAppendCompletionEntry
# =============================================================================
content = content.replace('autoAppendCompletionEntry', '_appendCompletionEntry')

# =============================================================================
# Final verification
# =============================================================================
remaining = content.count('autoAppendCompletionEntry')
print(f'Applied: {applied}')
print(f'Errors:  {errors}')
print(f'Remaining autoAppendCompletionEntry hits: {remaining}')

if errors:
    print('\nFAILED — not writing file')
    import sys; sys.exit(1)

with open('src/server.js', 'w', encoding='utf-8') as f:
    f.write(content)
print('server.js written successfully')
