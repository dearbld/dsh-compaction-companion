"use strict";
// Pressure checks: run once before the host's own compaction check, using the host engine's own
// compactPressure (region selection, summarization and commit are not reimplemented). The only
// change is the lens: the measurements it sees are calibrated against real usage, and pruning
// spares tool results the model has not read yet. The engine object itself is not modified.
// Why calibrate: the host estimates 4 characters per token, which undercounts non-English text by
// more than half. The ordinary trigger line has measured provider usage behind it and is fine;
// what is off is (1) at a model switch only the estimate exists, so a long session can be admitted
// past the line and pay for a full-window cache miss; (2) the retained tail is counted on the
// estimate, so asking for 16% keeps about a third; (3) re-checking after a compaction discounts
// what was removed by half and can report the session as still below the line.
// Errors never block: log one line and fall through to the host check, exactly as without this plugin.

const CLAUDE = "anthropic";
/** Used when switching to Claude with no measured scale (median of the observed switches). */
const CLAUDE_SCALE = 2.65;
/** Cap for the switch scale. */
const SWITCH_SCALE_MAX = 5;
/** Cap for the measured (anchor) scale. */
const ANCHOR_SCALE_MAX = 6;
/** Tail kept after compaction, as a share of the window, on measured usage. A preset's 0.05 is a stopgap for unscaled counts and must not be reused once counts are scaled. */
const RETAIN_RATIO = .16;
/** After pruning, if less than this share of the window is left, compact in the same step: pruning alone leaves the session a few steps from another compaction and wastes one cache pass. */
const EDGE_BAND = .1;

const routed = (config) => typeof config?.provider === "string" && config.provider !== "" && typeof config.model === "string" && config.model !== "";
const routeOf = (config) => `${config.provider}/${config.model}`;

/** The header the first request after a model switch will use; undefined when nothing switched or no request has been sent yet. Mirrors the host's non-exported switchedHeader. */
function switchedHeader(previous, selection) {
	if (!routed(previous?.config) || !routed(selection)) return undefined;
	if (previous.config.provider === selection.provider && previous.config.model === selection.model) return undefined;
	const config = { ...previous.config, ...selection };
	if (selection.reasoningEffort === undefined) delete config.reasoningEffort;
	if (previous.adapterDefaults?.maxTokens === true) delete config.maxTokens;
	const header = { ...previous, config };
	delete header.adapterDefaults;
	return header;
}

/**
 * Measured scale = real usage of the latest answer / the estimate for the same span; undefined when
 * the latest header has no measured answer yet.
 * The meter does not expose the estimate of the tool table alone, so measure once more with a header
 * that differs only in maxTokens: with a mismatched header it necessarily estimates from scratch.
 */
function anchorScale(meter, session) {
	const own = meter.measure(session);
	if (own.baseline.kind !== "usage") return undefined;
	const header = session.requestHeader();
	const probe = meter.measure(session, { ...header, config: { ...header.config, maxTokens: (header.config.maxTokens ?? 0) + 1 } });
	const anchor = probe.baseline.tokens - probe.surfaceTokens + own.surfaceTokens - own.surfaceDeltaTokens;
	return anchor > 0 ? Math.min(ANCHOR_SCALE_MAX, Math.max(1, own.baseline.tokens / anchor)) : undefined;
}

/**
 * How many times the estimate must be multiplied at a model switch, two decimals, capped at 5.
 * Switching to Claude: 1.1 + 0.75 x the previous model's measured scale, or 2.65 without a
 * measurement; Claude to Claude shares a tokenizer, so the measured scale is used as is.
 * Switching anywhere else: the measured scale, or 1 (host behaviour) without one.
 */
function switchScale({ from, to, anchor }) {
	let scale;
	if (to !== CLAUDE) scale = anchor ?? 1;
	else if (anchor === undefined) scale = CLAUDE_SCALE;
	else scale = from === CLAUDE ? anchor : 1.1 + .75 * anchor;
	return Math.min(SWITCH_SCALE_MAX, Math.round(scale * 100) / 100);
}

/** Prefix a shortened tool result with one line saying where the original is: without it the model reads the cut as a truncation at read time. */
function pruneNote(session, seq) {
	const chars = session.deriveEventMessage(session.eventAt(seq)).content.reduce((sum, block) => sum + (block.type === "text" ? [...block.text].length : 0), 0);
	return `[The host shortened this tool result to free context; it was not truncated when it was read. Original event seq=${seq}, original length ${chars} characters; use history_read for the full text]`;
}

/**
 * Wrap the host pruner: tool results after the latest assistant message have not been seen by the
 * model yet, so leave them out of this pass; a shortened result gets a note line.
 * The pruning and its bookkeeping stay the host's; only the session surface it sees is shorter.
 */
function guardedPruner(pruner, onPruned) {
	return {
		pruneSession(session) {
			const { nodes } = session.surface;
			const seen = nodes.findLastIndex((seq) => session.eventAt(seq).type === "assistant/message") + 1;
			const result = pruner.pruneSession({
				surface: { nodes: nodes.slice(0, seen) },
				eventAt: (seq) => session.eventAt(seq),
				deriveEventMessage: (event) => session.deriveEventMessage(event),
				append(type, data, options) {
					if (type !== "tool/result") return session.append(type, data, options);
					const note = { type: "text", text: pruneNote(session, options.surfaceOp.startSeq) };
					return session.append(type, { ...data, message: Object.freeze({ ...data.message, content: Object.freeze([note, ...data.message.content]) }) }, options);
				},
			});
			if (result.pruned.length > 0) onPruned(result.pruned.length);
			return result;
		},
	};
}

/**
 * Check the line once; when over it, prune first and then compact at most once.
 * @param header the request header to judge: the new model's right after a switch, otherwise the latest request's.
 * @param switched whether this is the switch step.
 * @returns the note for the log line; null when the model card reports no window, leaving the error to the host.
 */
async function relieve({ llm, meter, engine, agent, header, switched, signal }) {
	const { session } = agent;
	const info = await llm.resolveModelInfo(header.config.provider, header.config.model, signal);
	if (info.context === undefined) return null;
	const anchor = anchorScale(meter, session);
	const from = session.requestHeader().config;
	const estimate = switched ? switchScale({ from: from.provider, to: header.config.provider, anchor }) : 1;
	const region = anchor ?? estimate;
	const note = { cause: switched ? "switch" : "pressure", from: routeOf(from), to: routeOf(header.config), anchor, k: switched ? estimate : region, pruned: 0, result: "admit" };
	let edge = 0;

	// Calibration: an estimate-based baseline is scaled as a whole; a usage-based baseline scales
	// only what was added after it. Every message is priced with the same ruler.
	const measure = (...args) => {
		const raw = meter.measure(...args);
		const usage = raw.baseline.kind === "usage";
		const k = usage ? region : estimate;
		const judged = usage ? Math.max(0, Math.round(raw.baseline.tokens + raw.surfaceDeltaTokens * k)) : Math.ceil(raw.totalTokens * k);
		if (note.raw === undefined) Object.assign(note, { raw: raw.totalTokens, judged });
		const totalTokens = judged + edge;
		edge = 0;
		return { ...raw, totalTokens, nodes: raw.nodes.map((node) => ({ ...node, tokens: node.tokens * k })) };
	};
	const tokenMeter = { measure, estimateMessage: (message) => meter.estimateMessage(message) * region };
	const pruner = engine.ctx.get("toolResultPruner");
	const guarded = pruner === undefined ? undefined : guardedPruner(pruner, (count) => {
		note.pruned = count;
		edge = Math.floor(EDGE_BAND * info.context.contextWindow); // applies to the very next line check only
	});
	const scaled = estimate !== 1 || anchor !== undefined;
	const view = Object.create(engine, {
		ctx: { value: engine.ctx.extend({ tokenMeter, get: (name) => (name === "toolResultPruner" ? guarded : engine.ctx.get(name)) }) },
		config: { value: { ...engine.config, compactionRetries: 0, ...(scaled && engine.config.retainTokens === undefined ? { retainRatio: RETAIN_RATIO } : {}) } },
		compactRegion: { value: async (...args) => {
			const result = await engine.compactRegion.apply(view, args);
			note.result = "compacted";
			return result;
		} },
	});
	try {
		await view.compactPressure(agent, header, signal, false);
		if (note.result === "admit" && note.pruned > 0) note.result = "pruned";
	} catch (error) {
		note.error = error instanceof Error ? error.message : String(error);
		if (note.result !== "compacted") note.result = signal.aborted ? "aborted" : "failed";
	}
	note.after = measure(session, header).totalTokens;
	return note;
}

module.exports = { CLAUDE_SCALE, RETAIN_RATIO, EDGE_BAND, routed, switchedHeader, anchorScale, switchScale, guardedPruner, relieve };
