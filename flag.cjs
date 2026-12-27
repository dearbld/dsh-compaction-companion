"use strict";
// Flags: read from ~/.dsh/flags/compaction-gate, one key=value per line, at most 4 KB.
// Only three keys are recognized; any other key in the file is neither read nor reported.
// Defaults are "on".
// stat first and re-read only when the signature (ino, size, mtime) changes: hot reload, no
// restart. A missing, oversized or unreadable file falls back to the defaults.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const FLAG_PATH = path.join(os.homedir(), ".dsh", "flags", "compaction-gate");
const MAX_BYTES = 4096;
/**
 * prompt: custom = summarize with the configured instruction; official = keep the host instruction.
 * switch_admit: on = compact before the first request after a model switch; off, observe = host behaviour.
 * calib: on = calibrate ordinary pressure compaction against measured usage, spare fresh tool
 * results from pruning and compact again when pruning lands close to the line; off = host behaviour.
 */
const DEFAULTS = Object.freeze({ prompt: "custom", switch_admit: "on", calib: "on" });
const VALUES = Object.freeze({ prompt: ["custom", "official"], switch_admit: ["on", "off", "observe"], calib: ["on", "off"] });

/** Parse the flag text; a bad value falls back to the default and reports a short key through warn. */
function parseFlag(text, warn = () => {}) {
	const out = { ...DEFAULTS };
	for (const raw of text.split(/\r?\n/)) {
		const [, key, value] = /^\s*([a-z_0-9]+)\s*=\s*(.*?)\s*$/.exec(raw) ?? [];
		if (key === undefined || !Object.hasOwn(VALUES, key)) continue;
		if (VALUES[key].includes(value)) out[key] = value;
		else warn(`bad-value:${key}`);
	}
	return Object.freeze(out);
}

/** Each instance keeps its own signature cache; io and file are injectable for tests. */
function createReader({ file = FLAG_PATH, io = fs, warn = () => {} } = {}) {
	let signature = null;
	let data = DEFAULTS;
	return {
		read() {
			let st;
			try {
				st = io.statSync(file);
			} catch {
				signature = null;
				data = DEFAULTS;
				return data;
			}
			const next = `${st.ino}:${st.size}:${st.mtimeMs}`;
			if (next === signature) return data;
			signature = next;
			data = DEFAULTS;
			if (!st.isFile() || st.size > MAX_BYTES) {
				warn("not-file-or-too-big");
				return data;
			}
			try {
				data = parseFlag(io.readFileSync(file, "utf8"), warn);
			} catch {
				warn("read-failed");
			}
			return data;
		},
	};
}

module.exports = { FLAG_PATH, DEFAULTS, parseFlag, createReader };
