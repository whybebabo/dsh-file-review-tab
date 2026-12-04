/** Host-side, workspace-contained undo / redo service for produced text diffs. */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import type { AnchorRequest, AnchorResult, FileReviewAction, FileReviewChange, FileReviewRequest, FileReviewResult, RecordedAnchor, RecordedMutation, RecordedRequest, RecordedResult } from './change-types.ts';
/** A settled mutation whose coordinates have not been computed yet. */
interface PendingAnchors {
    readonly path: string;
    readonly before: string | null;
    readonly after: string;
}
/** Apply a complete file's hunk sequence in memory, or report a strict mismatch. */
export declare function transformFile(text: string, file: FileReviewChange, action: FileReviewAction): string | null;
/** Host service published as the `fileReview` Remote namespace. */
export declare class FileReviewService extends TypertRemoteService {
    /** Per-agent record of Code Mode (`run_code`) file mutations, dispatch order. */
    private readonly recordLog;
    /** Per-agent `rootCallId` index over {@link recordLog}. */
    private readonly recordIndex;
    /**
     * Per-agent map of call id to the hunk coordinates that call applied.
     *
     * Keyed by call id alone: a mutation call writes one path, so the id already
     * names the settlement the anchors belong to. Re-recording an id replaces its
     * entry (a replay never duplicates), and insertion order is what the cap
     * evicts by.
     */
    private readonly anchorLog;
    /** Settled mutations whose coordinates are still queued for computation. */
    private readonly pendingAnchors;
    /** Whether a deferred coordinate flush is already scheduled. */
    private flushScheduled;
    constructor(ctx: Context);
    /** Append one nested (Code Mode) file mutation for the receiving agent. */
    recordMutation(agent: Agent, mutation: RecordedMutation): void;
    private indexMutation;
    private rebuildRecordIndex;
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
    recordAnchors(agent: Agent, entry: RecordedAnchor): void;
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
    recordAnchorsDeferred(agent: Agent, entry: PendingAnchors & {
        readonly callId: string;
    }): void;
    private scheduleAnchorFlush;
    private flushPendingAnchors;
    private commitAnchors;
    private storeAnchors;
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
    anchors(agent: Agent, request: AnchorRequest): Promise<AnchorResult>;
    /** Return the recorded mutations for the requested `run_code` roots. */
    recorded(agent: Agent, request: RecordedRequest): Promise<RecordedResult>;
    /** Inspect current disk state without changing files. */
    status(agent: Agent, request: FileReviewRequest): Promise<FileReviewResult>;
    /** Toggle every independently safe file while the receiving Agent is idle. */
    apply(agent: Agent, request: FileReviewRequest): Promise<FileReviewResult>;
}
export {};
//# sourceMappingURL=file-review-service.d.ts.map