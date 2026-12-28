# dsh-compaction-companion

A companion plugin for DSH's built-in context compaction. It uses public hooks only — no host file is patched — and adds two things:

1. **A configurable summary instruction.** The instruction the host sends to the model when it compacts a session is replaced with your own text, or with a neutral generic default.
2. **Calibrated pressure checks.** The token counts that decide *when* to compact, how much tail to keep and which tool results may be pruned are calibrated against measured usage instead of the host's character-based estimate.

If the plugin is not loaded, or anything in it throws, the host's own compaction runs exactly as it would without it. This plugin never disables compaction.

## What it changes

| | Host default | With this plugin |
|---|---|---|
| Summary instruction | fixed English text | your instruction (config/env), or a neutral generic default |
| Compact before a model switch | decided on the estimate (4 chars ≈ 1 token) | the estimate is scaled by a measured factor, so a long session compacts before the first request on the new model |
| Tail kept after compaction | configured ratio, counted on the estimate | 0.16 of the window, counted on measured usage |
| Pruning long tool results | prunes everything prunable | results the model has not read yet are left alone; a shortened result carries a note with the original event sequence number and length |
| Just above the line after pruning | stops | compacts in the same step when less than 10% of the window is left |

Region selection, summarization and commit are the host engine's own code, and the numbers written to the session record stay the host's unscaled values.

## Install

### From source (currently available)

```bash
dsh plugin --profile web add git+https://github.com/dearbld/dsh-compaction-companion.git
```

The spec is the GitHub repository address. DSH runs pnpm in the profile directory to fetch the package from git and checks the package's bundle declaration.

### From npm (not yet published)

```bash
dsh plugin --profile web add dsh-compaction-companion
```

This package is not on npm yet; use the source install above. The command will work once the package is published to the npm registry.

`--profile <name>` picks the profile; `dsh plugin` forwards the remaining arguments to pnpm in that profile directory.

The package ships its own bundle patch (`dsh.bundle.patch` → `cordis.patch.yml`), so installing it activates the plugin without editing your profile. Only if you deselect the bundle, mount it in the profile's own patch layer, `~/.dsh/profiles/<profile>/cordis.patch.yml`:

```yaml
- insert:
    - id: dsh-compaction-companion
      name: dsh-compaction-companion
```

Restart the profile after a manual mount. To uninstall, remove the dependency (and that entry, if you added one).

## Configuration

### Instruction

Resolved once, at plugin load. Precedence:

| Source | Key | Notes |
|---|---|---|
| plugin config | `instruction` | string, highest precedence |
| environment | `DSH_COMPACTION_COMPANION_INSTRUCTION` | string, used when the config does not set one |
| built-in | — | neutral generic English instruction |

Blank or non-string values count as "not provided". The text replaces the host instruction verbatim, so it must be a complete instruction, including rules such as "output only the checkpoint text". The startup line reports which source is active: `instruction=default`, `instruction=config` or `instruction=env`.

Example, in the same patch entry:

```yaml
- insert:
    - id: dsh-compaction-companion
      name: dsh-compaction-companion
      config:
        instruction: |
          You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary
          for another LLM that will resume the task.
          ...
          Output only the checkpoint text: do not call any tool.
```

### Flags

File: `~/.dsh/flags/compaction-gate` — one `key=value` per line, at most 4 KB. It is re-read whenever it changes, so edits take effect on the next step without a restart. Unknown keys are ignored; a bad value falls back to the default and logs one warning.

| Key | Values | Default | Meaning |
|---|---|---|---|
| `prompt` | `custom`, `official` | `custom` | `official` keeps the host instruction |
| `switch_admit` | `on`, `off`, `observe` | `on` | `on` compacts before the first request after a model switch; any other value follows the host |
| `calib` | `on`, `off` | `on` | `on` calibrates ordinary pressure compaction; `off` follows the host |

With all three off the plugin is equivalent to not being installed.

## Behaviour

- **Instruction swap.** The plugin listens on `llm/stream`. When the call's purpose is `compaction`, it replaces the last message — the host instruction — and leaves the conversation before it untouched, so the provider's prefix cache still hits. The swap happens only when that message is byte-identical to the pinned host instruction (sha256 of the instruction shipped with dsh 0.3.0-rc.4). If a host upgrade rewords it, the plugin passes the message through and logs one warning; update `OFFICIAL_SHA256` in `prompt.cjs` after reading the new text.
- **Pressure checks.** The plugin listens on `agent/pre-step` and runs the host engine's own `compactPressure` once, through a view whose token meter returns calibrated counts. It acts only when the host engine exposes `compactPressure` and its `auto` config is on; otherwise the host decides alone.
- **Model switch.** When the next request would go to a different provider or model, the plugin judges the line with the new model's scale and compacts before that first request.
- **Pruning.** Tool results newer than the latest assistant message are hidden from the pruner, so the model still sees what it just read. A shortened result gets a one-line note naming the original event sequence number and length.

## Safety

- **Not loaded or failing means host behaviour.** Every hook wraps its work in `try`/`catch` and always calls `next()`. A failure logs one warning line and the request continues; the host's own compaction check still runs.
- **No host patching.** Only public hooks and services are used (`llm/stream`, `agent/pre-step`, `llm`, `tokenMeter`, `compaction`, `agentPresets`, `toolResultPruner`), so a host upgrade needs no re-patching.
- **No writes, no network.** The plugin writes nothing but log lines on stderr and makes no network calls of its own.

## Logging (stderr)

```
compaction-companion: online v=0.1.0 instruction=default prompt=custom switch_admit=on calib=on
compaction-companion: warn <message>
compaction-companion: sess=<first 8 hex of sha256(session id)> cause=switch|pressure from= to= raw=<host estimate> anchor=<measured scale, - when none> k=<scale used> judged=<calibrated> result=admit|pruned|compacted|failed|aborted pruned=<count> after=<calibrated total afterwards> ms= [error=]
```

One startup line; one line per model switch; on ordinary steps only when something was pruned, compacted or failed; one `warn` line per distinct condition.

## Known limitation

After this plugin compacts, the host runs its own check again on unscaled numbers. When measured usage is more than about 30% above the line, the host may compact a second time; that second pass does not spare fresh tool results.

## Requirements

- DSH `>=0.3.0-rc.4` (the instruction pin was verified against 0.3.0-rc.4)
- Node.js `>=18`

## License

MIT — see [LICENSE](./LICENSE).
