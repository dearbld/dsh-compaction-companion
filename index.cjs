"use strict";
// dsh-compaction-companion: a companion for the host's context compaction, built only on public hooks.
//   1. Summary instruction: the host's fixed instruction is replaced with a configurable one
//      (config.instruction, or DSH_COMPACTION_COMPANION_INSTRUCTION, else a neutral generic text).
//   2. Pressure checks: counts are calibrated against measured usage — compact before the first
//      request after a model switch, keep a measured tail, re-check after compacting, spare fresh
//      tool results from pruning, compact again when pruning lands close to the line (pressure.cjs).
// No host file is modified, so a host upgrade needs no re-patching; when this plugin is not loaded
// or throws, the host behaves exactly as it does without it — compaction is never disabled.
const { createHash } = require("node:crypto");
const { version } = require("./package.json");
const flag = require("./flag.cjs");
const { resolveInstruction, swapInstruction } = require("./prompt.cjs");
const { relieve, routed, switchedHeader } = require("./pressure.cjs");

const sessionTag = (session) => createHash("sha256").update(String(session.id)).digest("hex").slice(0, 8);
const messageOf = (error) => String(error?.message ?? error).replace(/\s+/g, " ").slice(0, 200);

/** One line per switch, prune, compaction or failure; nothing when the session stayed below the line. Compaction itself is recorded by the host in the session's compaction/* events. */
function logLine(tag, note, ms) {
	const fields = [`sess=${tag}`, `cause=${note.cause}`, `from=${note.from}`, `to=${note.to}`, `raw=${note.raw}`, `anchor=${note.anchor?.toFixed(2) ?? "-"}`, `k=${Number(note.k.toFixed(2))}`, `judged=${note.judged}`, `result=${note.result}`, `pruned=${note.pruned}`, `after=${note.after}`, `ms=${ms}`];
	if (note.error !== undefined) fields.push(`error=${JSON.stringify(messageOf(note.error))}`);
	return `compaction-companion: ${fields.join(" ")}`;
}

function setup(ctx, config = {}) {
	const { flagFile = flag.FLAG_PATH, instruction, write = (line) => process.stderr.write(`${line}\n`) } = config ?? {};
	// Startup and warning lines go straight to stderr: on a production host ctx.logger may not reach
	// any log, and a plugin that stands aside silently is invisible.
	const warned = new Set();
	const warnOnce = (key, message) => {
		if (warned.has(key)) return;
		warned.add(key);
		write(`compaction-companion: warn ${message}`);
	};
	const flags = flag.createReader({ file: flagFile, warn: (key) => warnOnce(`flag:${key}`, `flag ${flagFile}: ${key}, using the default for that key`) });
	const custom = resolveInstruction({ config: { instruction }, env: process.env });

	ctx.on("llm/stream", (options, next) => {
		try {
			if (options?.purpose === "compaction" && flags.read().prompt === "custom" && swapInstruction(options, custom.text) === "unknown") warnOnce("prompt", "host summary instruction not recognized (the host probably reworded it); passing through, the summary uses the host instruction");
		} catch (error) {
			warnOnce("prompt-error", `instruction swap failed, passing through: ${messageOf(error)}`);
		}
		return next();
	}, { prepend: true });

	ctx.on("agent/pre-step", async ({ agent, signal, modelSelection }, next) => {
		try {
			const settings = flags.read();
			const current = agent.session.requestHeader();
			const target = switchedHeader(current, modelSelection);
			const switched = target !== undefined;
			if (!signal.aborted && routed(current?.config) && settings[switched ? "switch_admit" : "calib"] === "on") {
				// The compaction engine is isolated per preset, so take the one this session runs on;
				// a session without a preset uses the host-level engine (what ctx returns there is a
				// proxy, so unwrap it back to the original).
				const found = ctx.get("agentPresets")?.serviceFor(agent, "compaction") ?? ctx.get("compaction");
				const engine = found?.[Symbol.for("cordis.original")] ?? found;
				if (engine !== undefined && typeof engine.compactPressure !== "function") warnOnce("engine", "host compaction engine has no compactPressure (the host probably changed it); pressure checks follow the host");
				else if (engine?.config.auto) {
					const started = performance.now();
					const note = await relieve({ llm: ctx.llm, meter: ctx.tokenMeter, engine, agent, header: target ?? current, switched, signal });
					if (note !== null && (switched || note.result !== "admit")) write(logLine(sessionTag(agent.session), note, Math.round(performance.now() - started)));
				}
			}
		} catch (error) {
			warnOnce("pressure-error", `pressure check failed, following the host: ${messageOf(error)}`);
		}
		return next();
	}, { prepend: true });

	write(`compaction-companion: online v=${version} instruction=${custom.source} ${Object.entries(flags.read()).map(([key, value]) => `${key}=${value}`).join(" ")}`);
}

module.exports = {
	name: "dsh-compaction-companion",
	inject: ["llm", "tokenMeter"],
	apply(ctx, config) {
		setup(ctx, config);
	},
	_setup: setup, // for tests: override the flag file path and the log sink
	_logLine: logLine,
};
