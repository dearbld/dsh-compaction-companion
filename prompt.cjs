"use strict";
// Summary instruction: right before the compaction model call goes out, replace the last message
// (the host's built-in instruction) with a configurable instruction.
// The host instruction itself is not configurable, but the call options carry
// purpose: "compaction" and are not frozen, so an llm/stream listener can rewrite that one message
// without touching host files. Everything before it — the conversation itself — stays
// byte-identical, so the provider's prefix cache still hits. When the last message is not the
// pinned host instruction, pass through untouched: the host instruction is always better than no
// compaction at all.
const { createHash } = require("node:crypto");

/** Neutral generic instruction used when neither plugin config nor environment supplies one. */
const DEFAULT_INSTRUCTION = [
	"You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.",
	"",
	"Write the summary in the language of the conversation. Use exactly the Markdown sections below, in this order, and write \"(none)\" for an empty section. Use concise bullet points, not prose paragraphs.",
	"",
	"## Main request and intent",
	"- [the user's original and evolving goals; quote the exact wording where it matters]",
	"",
	"## Key technical concepts",
	"- [technologies, frameworks, patterns and conventions in play]",
	"",
	"## Files and code",
	"- [exact paths: why they matter, key changes or snippets]",
	"",
	"## Errors and fixes",
	"- [error: how it was resolved, and any user feedback about it]",
	"",
	"## Pending tasks",
	"- [work explicitly requested and not yet finished]",
	"",
	"## Current work",
	"- [what was in progress at the moment of this checkpoint]",
	"",
	"## Next step",
	"- [the single next action that follows the most recent request, or \"(none)\"]",
	"",
	"## Key context",
	"- [decisions and their reasons, constraints, user preferences, open questions, data needed to continue]",
	"",
	"Rules:",
	"- Keep exact file paths, commands, error strings, identifiers, numbers, function signatures and syntax fragments.",
	"- Record user corrections and explicit instructions faithfully; when the user changed their mind, the later statement wins.",
	"- Never copy secret values (API keys, tokens, passwords) into the summary; at most name the file or the key and note that the value was not read.",
	"- Do not mention this summarization request and do not mention that the context was compacted.",
	"- Output only the checkpoint text: do not call any tool and take no other action.",
	"- If the conversation contains an earlier <compacted-summary> block, treat it as input, not as this output: keep what is still true, drop or rewrite what later turns completed or overturned, and merge newer information instead of copying it forward.",
	""
].join("\n");

/** Environment variable holding the instruction text (read once, at plugin load). */
const INSTRUCTION_ENV = "DSH_COMPACTION_COMPANION_INSTRUCTION";

/**
 * Resolve the instruction to swap in.
 * Precedence: config.instruction, then the environment variable, then the built-in default.
 * A blank or non-string value counts as "not provided".
 * @returns the text and where it came from ("config" | "env" | "default").
 */
function resolveInstruction({ config = {}, env = process.env } = {}) {
	if (typeof config?.instruction === "string" && config.instruction.trim() !== "") return { text: config.instruction, source: "config" };
	const fromEnv = env?.[INSTRUCTION_ENV];
	if (typeof fromEnv === "string" && fromEnv.trim() !== "") return { text: fromEnv, source: "env" };
	return { text: DEFAULT_INSTRUCTION, source: "default" };
}

/**
 * sha256 of the host's built-in compaction instruction (verified against dsh 0.3.0-rc.4).
 * The pin covers the full text: a single changed byte means the host reworded it and the swap is
 * skipped. (Comparing only the opening sentence would let a changed tail be silently overridden.)
 */
const OFFICIAL_SHA256 = "1ae7e26f69afaf696dc64931ef12b99a0dc0be0cbce6a50e251e9cf0e6e0d57e";
const isOfficial = (text) => createHash("sha256").update(text).digest("hex") === OFFICIAL_SHA256;

/**
 * Replace the last message's instruction.
 * @returns "swapped"; "other" when this is not a compaction call; "unknown" (message left
 * untouched) when the last message is not the pinned host instruction.
 */
function swapInstruction(options, text = DEFAULT_INSTRUCTION) {
	if (options?.purpose !== "compaction") return "other";
	const messages = options.messages;
	const last = Array.isArray(messages) ? messages.at(-1) : undefined;
	const block = last?.role === "user" && last.content?.length === 1 ? last.content[0] : undefined;
	if (block?.type !== "text" || !isOfficial(block.text)) return "unknown";
	options.messages = [...messages.slice(0, -1), Object.freeze({ ...last, content: Object.freeze([Object.freeze({ ...block, text })]) })];
	return "swapped";
}

module.exports = { DEFAULT_INSTRUCTION, INSTRUCTION_ENV, OFFICIAL_SHA256, isOfficial, resolveInstruction, swapInstruction };
