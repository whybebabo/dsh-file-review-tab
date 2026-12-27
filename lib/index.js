import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { writeFileAtomic } from "@deepseek-ai/dsh-atomic-write";
import { TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { structuredPatch } from "diff";
//#region src/mutation-order.ts
/**
* Order settlements by their recorded event sequence, so undo/redo walk the
* file's history in the order it actually happened.
*
* This is what keeps a `run_code` mutation and a model-direct edit to the same
* file from being applied out of order: the two arrive through different
* channels (the conversation snapshot vs. the Host recorder) and are merged
* asynchronously, so the array order is a merge artifact rather than history.
*
* Only when EVERY entry carries a sequence is the order provable. A partially
* stamped list keeps its incoming order, which is the conservative choice —
* guessing at the position of an unstamped settlement could silently corrupt a
* file. The sort is stable, so entries sharing one sequence (a single
* `run_code` root's nested dispatch chain) keep their dispatch order.
*
* @param entries - Settlements or events carrying an optional `seq`.
* @returns A new array in ascending event order, or the same order when unprovable.
*/
function orderBySequence(entries) {
	if (entries.some((entry) => entry.seq === void 0)) return [...entries];
	return [...entries].sort((left, right) => left.seq - right.seq);
}
/**
* Split one path's hunks into contiguous same-coordinate groups, in settlement
* order. Hunks that carry no `mutation` form a single group.
* @param diffs - One path's accumulated hunks, in settlement order.
* @returns The groups, in settlement order.
*/
function mutationGroups(diffs) {
	const groups = [];
	let current = null;
	let currentStamp;
	for (const diff of diffs) {
		if (current === null || diff.mutation !== currentStamp) {
			current = [];
			currentStamp = diff.mutation;
			groups.push(current);
		}
		current.push(diff);
	}
	return groups;
}
/**
* The order one settlement's hunks must be applied in: back-to-front by the
* anchor of the direction being applied, because a hunk that changes the line
* count would otherwise shift the anchors of the hunks behind it. This is what
* makes a multi-hunk redo land on the coordinates the hunks recorded instead of
* the ones left over after the first hunk moved them.
*
* Hunks without a line anchor are content-matched and so coordinate-free; they
* sort after the anchored ones, where they cannot invalidate a pending anchor.
* @param group - One settlement's hunks.
* @param action - Direction being applied.
* @returns The hunks in application order (descending anchor).
*/
function hunksForApply(group, action) {
	const anchorOf = (diff) => {
		return (action === "undo" ? diff.newStart : diff.oldStart) ?? Number.NEGATIVE_INFINITY;
	};
	return [...group].sort((left, right) => anchorOf(right) - anchorOf(left));
}
//#endregion
//#region src/anchor-locate.ts
/** Split file text into lines the way the diff basis does (a trailing LF is not a line). */
function contentLines(text) {
	if (text === "") return [];
	return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}
/** Index every line of a file by its text. */
function buildLineIndex(lines) {
	const index = /* @__PURE__ */ new Map();
	for (let at = 0; at < lines.length; at += 1) {
		const line = lines[at];
		const positions = index.get(line);
		if (positions === void 0) index.set(line, [at]);
		else positions.push(at);
	}
	return index;
}
/**
* The only line index where `block` matches `lines`, or null when the block is
* absent or ambiguous.
* @param lines - the file's lines.
* @param index - the file's {@link LineIndex}.
* @param block - the fragment's new side, as lines.
* @returns the 0-based index of the single match.
*/
function uniqueBlockAt(lines, index, block) {
	if (block.length === 0) return null;
	const last = lines.length - block.length;
	let found = null;
	for (const at of index.get(block[0]) ?? []) {
		if (at > last) break;
		let matches = true;
		for (let offset = 1; offset < block.length; offset += 1) if (lines[at + offset] !== block[offset]) {
			matches = false;
			break;
		}
		if (!matches) continue;
		if (found !== null) return null;
		found = at;
	}
	return found;
}
/**
* Coordinates for one call's fragments against an already-split file, or null
* when any of them is unplaceable.
*
* All fragments of a call must resolve: they came from one patch, so a partial
* answer would number part of a file and leave the rest to a per-hunk count.
* @param lines - the file's lines (LF basis).
* @param index - the same file's {@link LineIndex}.
* @param hunks - the call's fragments, in engine order.
* @returns one anchor per fragment, in the same order.
*/
function locateAnchorsInLines(lines, index, hunks) {
	const anchors = [];
	let addedByEarlierHunks = 0;
	for (const hunk of hunks) {
		const block = hunk.newText === "" ? [] : hunk.newText.replace(/\r\n?/g, "\n").split("\n");
		const at = uniqueBlockAt(lines, index, block);
		if (at === null) return null;
		const newStart = at + 1;
		anchors.push({
			oldStart: Math.max(0, newStart - addedByEarlierHunks),
			newStart
		});
		const oldSide = hunk.oldText === null ? [] : hunk.oldText.replace(/\r\n?/g, "\n").split("\n");
		addedByEarlierHunks += block.length - oldSide.length;
	}
	return anchors;
}
/**
* Hunk coordinates for one mutation, in the engine's hunk order.
* @param before - file text before the mutation, or null when it did not exist.
* @param after - file text after the mutation.
* @returns one anchor per applied hunk; empty when the texts do not differ.
*/
function hunkAnchors(before, after) {
	return structuredPatch("", "", before ?? "", after, void 0, void 0, { context: 3 }).hunks.map((hunk) => ({
		oldStart: hunk.oldStart,
		newStart: hunk.newStart
	}));
}
//#endregion
//#region src/reversible.ts
/**
* Whether one hunk carries both sides completely enough to replay exactly.
* @param diff - the hunk under test.
* @param path - the file the hunk claims to belong to.
* @returns true when the hunk can be undone/redone by exact replacement.
*/
function hunkReversible(diff, path) {
	if (diff.path !== path) return false;
	if (diff.oldText === null || diff.oldText === diff.newText) return false;
	if (diff.oldText === "" && diff.oldStart === void 0) return false;
	if (diff.newText === "" && diff.newStart === void 0) return false;
	return true;
}
/**
* Whether a file's whole change set is reversible: non-empty and every hunk
* passes {@link hunkReversible}.
* @param path - the path every hunk must name.
* @param diffs - the file's hunks, in settlement order.
* @returns true when the Host can replay the complete change.
*/
function changeReversible(path, diffs) {
	return diffs.length > 0 && diffs.every((diff) => hunkReversible(diff, path));
}
//#endregion
//#region src/file-review-service.ts
/** Host-side, workspace-contained undo / redo service for produced text diffs. */
/**
* The mutation tools' recorded hunks (both diff cards and Code Mode
* before/after values) ride the filesystem backend's LF-normalized basis,
* while files on disk may use CRLF. All hunk matching therefore runs on the
* normalized text; the write path restores the file's own line-ending style.
*/
function normalizeNewlines(text) {
	return text.includes("\r") ? text.replace(/\r\n/g, "\n").replace(/\r/g, "\n") : text;
}
function restoreNewlines(text, crlf) {
	return crlf ? text.replace(/\n/g, "\r\n") : text;
}
function inside(root, candidate) {
	const child = relative(root, candidate);
	return child === "" || !child.startsWith("..") && !isAbsolute(child);
}
/** Fatal UTF-8 decoding: invalid bytes throw instead of becoming U+FFFD. */
const UTF8 = new TextDecoder("utf-8", {
	fatal: true,
	ignoreBOM: true
});
/**
* Read one workspace file for hunk matching.
* @param roots - live, local workspace directories authorized for this request.
* @param requestedPath - the tool-reported path, relative or absolute.
*/
async function resolveFile(roots, requestedPath) {
	const candidate = resolve(roots.primary, requestedPath);
	const root = inside(roots.primary, candidate) ? roots.primary : isAbsolute(requestedPath) ? roots.extra.find((dir) => inside(dir, candidate)) : void 0;
	if (root === void 0) throw new Error("path is outside the session workspace");
	const linkStat = await lstat(candidate);
	if (linkStat.isSymbolicLink()) throw new Error("symbolic links are not supported");
	if (!linkStat.isFile()) throw new Error("path is not a regular file");
	const filename = await realpath(candidate);
	if (!inside(root, filename)) throw new Error("resolved path is outside the session workspace");
	const bytes = await readFile(filename);
	let text;
	try {
		text = UTF8.decode(bytes);
	} catch {
		throw new Error("file is not valid UTF-8 text");
	}
	const crlf = text.includes("\r");
	return {
		filename,
		mode: linkStat.mode & 511,
		bytes,
		text,
		crlf,
		lfText: normalizeNewlines(text)
	};
}
/** Offset of every line start, so a line number costs a lookup instead of a scan. */
function lineOffsets(text) {
	const offsets = [0];
	for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) offsets.push(at + 1);
	return offsets;
}
/** The offset a 1-based line starts at, or null when the text has no such line. */
function offsetAtLine(offsets, line) {
	if (!Number.isInteger(line) || line < 1 || line > offsets.length) return null;
	return offsets[line - 1];
}
/** `base` with every edit applied; edits must not overlap. */
function assemble(base, edits) {
	if (edits.length === 0) return base;
	const ordered = [...edits].sort((left, right) => left.start - right.start);
	const pieces = [];
	let cursor = 0;
	for (const edit of ordered) {
		pieces.push(base.slice(cursor, edit.start), edit.replacement);
		cursor = edit.end;
	}
	pieces.push(base.slice(cursor));
	return pieces.join("");
}
function sidesOf(diff, action) {
	return {
		source: action === "undo" ? diff.newText : diff.oldText,
		replacement: action === "undo" ? diff.oldText : diff.newText,
		line: action === "undo" ? diff.newStart : diff.oldStart
	};
}
/**
* Where one line-anchored hunk's source sits in `base`, or null when it is not
* at its recorded line. The anchor is the whole rule: a linked hunk is placed by
* its coordinate, so its text only has to agree with it.
*/
function locateAnchoredSource(base, offsets, source, line) {
	const at = offsetAtLine(offsets, line);
	if (at === null || base.slice(at, at + source.length) !== source) return null;
	return at;
}
/**
* Where one content-matched hunk's source sits in `base`, or null when it is
* absent or ambiguous.
*
* A hunk with no line anchor can only be placed by its text, so it must occur
* exactly once — the rule the Host has always applied. This only replaces the
* per-hunk scan from the file head with a plain `indexOf`.
*/
function locateContentSource(base, source) {
	if (source === "") return null;
	const at = base.indexOf(source);
	if (at === -1 || base.indexOf(source, at + 1) !== -1) return null;
	return at;
}
/**
* Apply one settlement's hunks in a single pass over the text.
*
* Every hunk is resolved against the same text and the result is assembled once,
* instead of re-scanning and re-copying the whole file per hunk. Resolving
* against one text is only equivalent to applying the hunks one after another
* when no edit disturbs another hunk's resolution, which is checked here:
*
* - the hunks run back-to-front, so every anchored one resolves above the edits
*   already placed and none of them can shift a lower anchor;
* - two edits may not overlap, nor start at the same offset (only reachable when
*   a side is empty, and the order between those two would decide the result);
* - no replacement may CREATE an occurrence of a content-matched source that is
*   still to be applied — that new occurrence is what the later `indexOf` would
*   have found instead. Only later sources need checking: a source applied
*   earlier in the walk has already resolved, so no later replacement can change
*   what it matched.
*
* The guard is bounded by the work it replaces: its cost is one scan of each
* replacement against the sources still pending, and the sum of the sources is
* at most the file, so it stays within the walk's own O(hunks × file).
*
* When any of those fails — or a hunk does not resolve — this returns undefined
* and the caller falls back to the exact sequential walk.
*/
function applyGroupBatched(base, group, action) {
	const edits = [];
	const contentSources = [];
	let offsets = null;
	for (const diff of hunksForApply(group, action)) {
		const { source, replacement, line } = sidesOf(diff, action);
		if (source === null || replacement === null) return void 0;
		let at;
		if (line === void 0) {
			at = locateContentSource(base, source);
			if (at === null) return void 0;
			contentSources.push({
				index: edits.length,
				source
			});
		} else {
			offsets ??= lineOffsets(base);
			at = locateAnchoredSource(base, offsets, source, line);
			if (at === null) return void 0;
		}
		edits.push({
			start: at,
			end: at + source.length,
			replacement
		});
	}
	const ordered = [...edits].sort((left, right) => left.start - right.start);
	for (let at = 1; at < ordered.length; at += 1) {
		const previous = ordered[at - 1];
		const current = ordered[at];
		if (current.start <= previous.start || current.start < previous.end) return void 0;
	}
	for (let index = 0; index < edits.length; index += 1) {
		const replacement = edits[index].replacement;
		if (replacement === "") continue;
		for (const entry of contentSources) {
			if (entry.index <= index) continue;
			if (replacement.includes(entry.source)) return void 0;
		}
	}
	return assemble(base, edits);
}
/** Apply one settlement's hunks one after another, each against the current text. */
function applyGroupSequential(text, group, action) {
	let next = text;
	for (const diff of hunksForApply(group, action)) {
		const { source, replacement, line } = sidesOf(diff, action);
		if (source === null || replacement === null) return null;
		const at = line === void 0 ? locateContentSource(next, source) : locateAnchoredSource(next, lineOffsets(next), source, line);
		if (at === null) return null;
		next = next.slice(0, at) + replacement + next.slice(at + source.length);
	}
	return next;
}
/** Apply one settlement's hunks: the batched pass when it is provably equivalent. */
function applyGroup(text, group, action) {
	if (group.length === 1) return applyGroupSequential(text, group, action);
	const batched = applyGroupBatched(text, group, action);
	return batched !== void 0 ? batched : applyGroupSequential(text, group, action);
}
/** Apply a complete file's hunk sequence in memory, or report a strict mismatch. */
function transformFile(text, file, action) {
	if (!changeReversible(file.path, file.diffs)) return null;
	const groups = orderBySequence(mutationGroups(file.diffs).map((group) => ({
		seq: group[0]?.seq,
		diffs: group
	}))).map((settlement) => settlement.diffs);
	const ordered = action === "undo" ? [...groups].reverse() : groups;
	let next = text;
	for (const group of ordered) {
		const applied = applyGroup(next, group, action);
		if (applied === null) return null;
		next = applied;
	}
	return next;
}
function hunkSidePresent(text, file, side) {
	let offsets = null;
	for (const diff of file.diffs) {
		const source = side === "old" ? diff.oldText : diff.newText;
		if (source === null) continue;
		const line = side === "old" ? diff.oldStart : diff.newStart;
		if (line !== void 0) {
			offsets ??= lineOffsets(text);
			const located = offsetAtLine(offsets, line);
			if (located === null || text.slice(located, located + source.length) !== source) return false;
		} else if (text.indexOf(source) === -1) return false;
	}
	return true;
}
function inspectText(text, file) {
	if (!changeReversible(file.path, file.diffs)) return {
		state: "unsupported",
		reason: "change has no complete reversible diff"
	};
	const undone = transformFile(text, file, "undo");
	if (undone !== null && hunkSidePresent(text, file, "new")) return {
		state: "applied",
		text,
		nextText: undone
	};
	const redone = transformFile(text, file, "redo");
	if (undone !== null && redone !== null) return {
		state: "undone",
		text,
		nextText: redone
	};
	if (undone !== null) return {
		state: "applied",
		text,
		nextText: undone
	};
	if (redone !== null) return {
		state: "undone",
		text,
		nextText: redone
	};
	return {
		state: "conflict",
		reason: "current content does not match the recorded change"
	};
}
async function inspectOne(root, file) {
	if (!changeReversible(file.path, file.diffs)) return {
		path: file.path,
		state: "unsupported",
		changed: false,
		reason: "change has no complete reversible diff"
	};
	try {
		const inspected = inspectText((await resolveFile(await root(), file.path)).lfText, file);
		return {
			path: file.path,
			state: inspected.state,
			changed: false,
			reason: inspected.reason
		};
	} catch (error) {
		return {
			path: file.path,
			state: "error",
			changed: false,
			reason: error instanceof Error ? error.message : String(error)
		};
	}
}
async function applyOne(root, file, action) {
	if (!changeReversible(file.path, file.diffs)) return {
		path: file.path,
		state: "unsupported",
		changed: false,
		reason: "change has no complete reversible diff"
	};
	try {
		const resolved = await resolveFile(await root(), file.path);
		const inspected = inspectText(resolved.lfText, file);
		const sourceState = action === "undo" ? "applied" : "undone";
		const targetState = action === "undo" ? "undone" : "applied";
		if (inspected.state === targetState) return {
			path: file.path,
			state: targetState,
			changed: false
		};
		if (inspected.state !== sourceState || inspected.nextText === void 0) return {
			path: file.path,
			state: inspected.state,
			changed: false,
			reason: inspected.reason
		};
		const current = await readFile(resolved.filename);
		if (!Buffer.from(resolved.bytes.buffer, resolved.bytes.byteOffset, resolved.bytes.byteLength).equals(current)) return {
			path: file.path,
			state: "conflict",
			changed: false,
			reason: "file changed while the operation was being prepared"
		};
		await writeFileAtomic(resolved.filename, restoreNewlines(inspected.nextText, resolved.crlf), { mode: resolved.mode });
		return {
			path: file.path,
			state: targetState,
			changed: true
		};
	} catch (error) {
		return {
			path: file.path,
			state: "error",
			changed: false,
			reason: error instanceof Error ? error.message : String(error)
		};
	}
}
/**
* Map with a bounded number of workers, preserving input order.
*
* `status` inspects every rendered row at once; an unbounded `Promise.all` over
* a long session opens that many file descriptors at the same time.
*/
async function mapWithLimit(items, limit, worker) {
	const results = new Array(items.length);
	let next = 0;
	const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const at = next;
			next += 1;
			results[at] = await worker(items[at]);
		}
	});
	await Promise.all(runners);
	return results;
}
/** Resolve only the directories authorized for this live Session, never its stale header. */
async function workspaceRoots(ctx, agent, writing) {
	const session = agent.session;
	const directory = ctx.get("workingDirectory");
	const sandbox = ctx.get("sandboxPolicy");
	if (!directory || !sandbox) throw new Error("session workspace policy unavailable");
	if (directory.host(session) !== void 0) throw new Error("local file review is unavailable for remote execution hosts");
	const policy = sandbox.resolve({ session });
	if (writing && policy.mode === "read-only") throw new Error("session workspace is read-only");
	if (!isAbsolute(policy.workspaceRoot)) throw new Error("session has no absolute workspace directory");
	const primary = await realpath(policy.workspaceRoot);
	const extra = [];
	for (const grant of new Set(policy.additionalWritableRoots)) {
		if (policy.mode === "read-only" || !isAbsolute(grant)) continue;
		try {
			const physical = await realpath(grant);
			if (relative(grant, physical) === "" && (await lstat(physical)).isDirectory()) extra.push(physical);
		} catch {}
	}
	return {
		primary,
		extra
	};
}
function rootResolver(ctx, agent, writing = false) {
	let pending;
	return () => pending ??= workspaceRoots(ctx, agent, writing);
}
/** Per-agent cap on recorded Code Mode mutations (oldest evicted first). */
const RECORDED_PER_AGENT_CAP = 4e3;
/**
* Per-agent cap on recorded hunk-coordinate sets (oldest evicted first).
*
* Kept separate from the Code Mode record log — and larger — because an anchor
* set is tiny (two integers per hunk, never file content) and every mutation has
* one, not just the programmatic ones.
*/
const ANCHORS_PER_AGENT_CAP = 8e3;
/**
* Largest before+after pair whose coordinates are still computed.
*
* Recording coordinates is a full Myers diff over both sides, and on a large
* unrelated pair (a `write` overwriting a whole file) that is seconds of CPU. A
* pair above this budget is left unrecorded on purpose: the client then asks for
* those coordinates through `anchors()`, which places the fragments in the file
* as it stands — the same fallback an unrecorded call already takes.
*/
const ANCHOR_TEXT_BUDGET = 524288;
/** How many files one `status` request reads at the same time. */
const STATUS_CONCURRENCY = 8;
function agentKey(agent) {
	return String(agent.id);
}
/** Host service published as the `fileReview` Remote namespace. */
var FileReviewService = class extends TypertRemoteService {
	/** Per-agent record of Code Mode (`run_code`) file mutations, dispatch order. */
	recordLog = /* @__PURE__ */ new Map();
	/** Per-agent `rootCallId` index over {@link recordLog}. */
	recordIndex = /* @__PURE__ */ new Map();
	/**
	* Per-agent map of call id to the hunk coordinates that call applied.
	*
	* Keyed by call id alone: a mutation call writes one path, so the id already
	* names the settlement the anchors belong to. Re-recording an id replaces its
	* entry (a replay never duplicates), and insertion order is what the cap
	* evicts by.
	*/
	anchorLog = /* @__PURE__ */ new Map();
	/** Settled mutations whose coordinates are still queued for computation. */
	pendingAnchors = /* @__PURE__ */ new Map();
	/** Whether a deferred coordinate flush is already scheduled. */
	flushScheduled = false;
	constructor(ctx) {
		super(ctx, "fileReview");
	}
	/** Append one nested (Code Mode) file mutation for the receiving agent. */
	recordMutation(agent, mutation) {
		const key = agentKey(agent);
		const list = this.recordLog.get(key);
		if (list === void 0) {
			this.recordLog.set(key, [mutation]);
			this.indexMutation(key, mutation);
			return;
		}
		list.push(mutation);
		this.indexMutation(key, mutation);
		if (list.length > RECORDED_PER_AGENT_CAP) {
			list.splice(0, list.length - RECORDED_PER_AGENT_CAP);
			this.rebuildRecordIndex(key);
		}
	}
	indexMutation(key, mutation) {
		let index = this.recordIndex.get(key);
		if (index === void 0) {
			index = /* @__PURE__ */ new Map();
			this.recordIndex.set(key, index);
		}
		const list = index.get(mutation.rootCallId);
		if (list === void 0) index.set(mutation.rootCallId, [mutation]);
		else list.push(mutation);
	}
	rebuildRecordIndex(key) {
		const index = /* @__PURE__ */ new Map();
		for (const mutation of this.recordLog.get(key) ?? []) {
			const list = index.get(mutation.rootCallId);
			if (list === void 0) index.set(mutation.rootCallId, [mutation]);
			else list.push(mutation);
		}
		this.recordIndex.set(key, index);
	}
	/**
	* Record one mutation's hunk coordinates, model-direct calls included.
	*
	* Called from `tools/post-execute` for every settled file mutation — that hook
	* is the last place the full before/after text exists, and therefore the only
	* place a hunk's absolute line numbers can still be recovered once the engine
	* has trimmed it down to context fragments.
	* @param agent - the agent that ran the mutation.
	* @param entry - the call id, path and per-hunk coordinates.
	*/
	recordAnchors(agent, entry) {
		this.storeAnchors(agentKey(agent), entry);
	}
	/**
	* Queue one settled mutation's coordinates for computation off the tool path.
	*
	* Computing them is a full diff over the mutation's before/after text, and the
	* recorder runs inside the tool waterfall: doing it inline made a whole-file
	* `write` stall the host for seconds. The text is kept only until the flush
	* runs, and `anchors()` computes any entry still queued when a client asks —
	* so the coordinates stay those of the settlement, never of a later edit.
	* @param agent - the agent that ran the mutation.
	* @param entry - the call id, path and the settlement's before/after text.
	*/
	recordAnchorsDeferred(agent, entry) {
		if ((entry.before?.length ?? 0) + entry.after.length > ANCHOR_TEXT_BUDGET) return;
		const key = agentKey(agent);
		let queue = this.pendingAnchors.get(key);
		if (queue === void 0) {
			queue = /* @__PURE__ */ new Map();
			this.pendingAnchors.set(key, queue);
		}
		queue.set(entry.callId, entry);
		this.scheduleAnchorFlush();
	}
	scheduleAnchorFlush() {
		if (this.flushScheduled) return;
		this.flushScheduled = true;
		setImmediate(() => {
			this.flushScheduled = false;
			this.flushPendingAnchors();
		});
	}
	flushPendingAnchors() {
		const work = [];
		for (const [key, queue] of this.pendingAnchors) {
			for (const [callId, entry] of queue) work.push([
				key,
				callId,
				entry
			]);
			queue.clear();
		}
		for (const [key, callId, entry] of work) this.commitAnchors(key, callId, entry);
	}
	commitAnchors(key, callId, entry) {
		try {
			this.storeAnchors(key, {
				callId,
				path: entry.path,
				anchors: hunkAnchors(entry.before, entry.after)
			});
		} catch {}
	}
	storeAnchors(key, entry) {
		let log = this.anchorLog.get(key);
		if (log === void 0) {
			log = /* @__PURE__ */ new Map();
			this.anchorLog.set(key, log);
		}
		log.delete(entry.callId);
		log.set(entry.callId, entry);
		if (log.size > ANCHORS_PER_AGENT_CAP) {
			const oldest = log.keys().next();
			if (!oldest.done) log.delete(oldest.value);
		}
	}
	/**
	* Coordinates for the requested mutation calls.
	*
	* Two sources, in order. A call the recorder saw answers with the coordinates
	* captured at settlement — exact, and immune to later edits. A call it did not
	* (the plugin was installed or restarted after the change) is placed in the
	* file as it stands now, which is where the reviewer wants to look anyway, and
	* only when every one of its fragments matches exactly one place in the file.
	* A call that resolves neither way is simply absent: the client keeps that
	* hunk's fragment-relative count, so a missing entry can only cost the
	* improvement, never the diff itself.
	*/
	async anchors(agent, request) {
		if (request.calls.length === 0) return { anchors: [] };
		const key = agentKey(agent);
		const anchors = [];
		const unplaced = [];
		for (const call of request.calls) {
			const queued = this.pendingAnchors.get(key)?.get(call.callId);
			if (queued !== void 0) {
				this.pendingAnchors.get(key)?.delete(call.callId);
				this.commitAnchors(key, call.callId, queued);
			}
			const recorded = this.anchorLog.get(key)?.get(call.callId);
			if (recorded !== void 0) {
				anchors.push(recorded);
				continue;
			}
			if (call.path === "" || call.hunks.length === 0) continue;
			unplaced.push(call);
		}
		if (unplaced.length === 0) return { anchors };
		const byPath = /* @__PURE__ */ new Map();
		for (const call of unplaced) {
			const group = byPath.get(call.path);
			if (group === void 0) byPath.set(call.path, [call]);
			else group.push(call);
		}
		const root = rootResolver(this.ctx, agent);
		for (const [path, calls] of byPath) try {
			const lines = contentLines((await resolveFile(await root(), path)).lfText);
			const index = buildLineIndex(lines);
			for (const call of calls) {
				const located = locateAnchorsInLines(lines, index, call.hunks);
				if (located !== null) anchors.push({
					callId: call.callId,
					path: call.path,
					anchors: located
				});
			}
		} catch {}
		return { anchors };
	}
	/** Return the recorded mutations for the requested `run_code` roots. */
	async recorded(agent, request) {
		if (request.rootCallIds.length === 0) return { mutations: [] };
		const key = agentKey(agent);
		const index = this.recordIndex.get(key);
		if (index === void 0) return { mutations: [] };
		const mutations = [];
		for (const rootCallId of new Set(request.rootCallIds)) {
			const list = index.get(rootCallId);
			if (list !== void 0) mutations.push(...list);
		}
		return { mutations };
	}
	/** Inspect current disk state without changing files. */
	async status(agent, request) {
		const root = rootResolver(this.ctx, agent);
		return { files: await mapWithLimit(request.files, STATUS_CONCURRENCY, (file) => inspectOne(root, file)) };
	}
	/** Toggle every independently safe file while the receiving Agent is idle. */
	async apply(agent, request) {
		return agent.runMaintenance(async () => {
			const root = rootResolver(this.ctx, agent, true);
			const files = [];
			for (const file of request.files) files.push(await applyOne(root, file, request.action));
			return { files };
		});
	}
};
//#endregion
//#region src/index.ts
/** File reads and edits require the live host selection and sandbox grants. */
const inject = ["workingDirectory", "sandboxPolicy"];
/**
* Record every settled file mutation for the browser-side review surfaces.
*
* Nested dispatch results carry no wire views — the diff cards only ride
* model-direct tool/call frames — so reviewing programmatic file edits needs a
* second source: this listener snapshots the full `before`/`after` content of
* every nested file mutation (`edit`/`write` — recognized by result shape, not
* tool name) into the `fileReview` service, which the browser half later turns
* into line-level hunks and merges into the owning `run_code` turn.
* @param ctx - host context carrying the tool waterfall.
*/
function apply(ctx) {
	const service = new FileReviewService(ctx);
	const emitter = ctx;
	ctx.effect(() => {
		const off = emitter.on("tools/post-execute", async (execRaw, resultRaw, nextRaw) => {
			const exec = execRaw;
			const result = resultRaw;
			const decision = await nextRaw();
			if (decision.kind !== "accept") return decision;
			if (exec.agent === void 0) return decision;
			const value = result.value;
			if (typeof value !== "object" || value === null || Array.isArray(value)) return decision;
			const candidate = value;
			if (typeof candidate.path !== "string" || typeof candidate.after !== "string") return decision;
			if (candidate.before !== null && typeof candidate.before !== "string") return decision;
			const before = candidate.before ?? null;
			service.recordAnchorsDeferred(exec.agent, {
				callId: String(exec.callId),
				path: candidate.path,
				before,
				after: candidate.after
			});
			if (exec.parent === void 0) return decision;
			service.recordMutation(exec.agent, {
				rootCallId: String(exec.rootCallId ?? exec.callId),
				name: exec.name,
				path: candidate.path,
				before,
				after: candidate.after
			});
			return decision;
		});
		return () => {
			off();
		};
	}, "file-review-tab: ptc recorder");
}
//#endregion
export { FileReviewService, apply, inject, transformFile };
