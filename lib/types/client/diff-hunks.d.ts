/**
 * Line pairing and hunk building shared by every comparison this plugin draws.
 *
 * The sidebar review tab and the chat hover preview both render dsh's own native
 * FileDiff markup, so pairing, numbering, hunk trimming and counting live here
 * once. Counts come from the same pairing the viewer draws with, which is what
 * keeps a "+N" badge from ever disagreeing with the lines on screen.
 *
 * Recorded changes arrive as full before/after snapshots, while dsh's own diff
 * service delivers pre-trimmed hunks. {@link toNativeHunks} bridges the two by
 * trimming context the same way, so a one-line edit in a long file renders as one
 * small hunk instead of the whole file.
 */
import type { HunkAnchor, ProducedFileDiff } from '../change-types.ts';
/** How one drawn line relates to the two sides of the comparison. */
export type DiffLineKind = 'context' | 'del' | 'add';
/** One line of a comparison, already numbered against both sides. */
export interface DiffLine {
    readonly kind: DiffLineKind;
    readonly oldNumber: number | null;
    readonly newNumber: number | null;
    readonly text: string;
}
/** Added and removed line totals. */
export interface DiffStats {
    readonly added: number;
    readonly removed: number;
}
/** Optional native note shown above a comparison. */
export type DiffNote = 'created' | 'deleted' | 'unchanged' | undefined;
/**
 * One comparison in the shape dsh's own FileDiff renders: a header coordinate
 * pair plus `+`/`-`/` ` prefixed lines.
 */
export interface NativeDiffHunk {
    readonly oldStart: number;
    readonly oldLines: number;
    readonly newStart: number;
    readonly newLines: number;
    readonly lines: readonly string[];
}
/** Whether a comparison touches only one side, which forces the unified view. */
export declare function isOneSided(hunks: readonly NativeDiffHunk[]): boolean;
/**
 * Pair one recorded before/after snapshot into numbered lines.
 *
 * `anchor` overrides where the pairing starts. The wire hunks the conversation
 * snapshot carries are context fragments with no line numbers at all, so without
 * an anchor their numbering can only start at 1 — a per-hunk counter, not the
 * file's lines. The Host knows each mutation's real coordinates (see
 * {@link HunkAnchor}) and this is where they enter the drawing.
 */
export declare function pairLines(diff: ProducedFileDiff, anchor?: HunkAnchor | undefined): DiffLine[];
/**
 * Count added and removed lines using the viewer's exact line-diff algorithm.
 *
 * The counts ride the same per-hunk memo the pairing uses, so a re-render costs
 * a map lookup per hunk instead of a fresh Myers diff.
 */
export declare function summarizeDiffs(diffs: readonly ProducedFileDiff[]): DiffStats;
/**
 * Derive the comparison note from the recorded change rather than hunk count alone.
 *
 * The creation note comes from the explicit `created` flag, never from
 * `oldText === null`. Null old text means the prior content is unavailable, and
 * that is also what `mutation-call.ts` synthesizes when a result carries no
 * `meta.diffs` for a `write` overwrite, a `str_replace_editor insert` or an
 * `edit` with an empty `old_string` — all edits to files that already existed.
 * Inferring creation from null labeled those "created in this turn".
 *
 * Creation is a FILE-level fact, so ANY authoritative creation record for the
 * path carries it. `diffs` holds one file's hunks in settlement order, and a
 * file created and then edited in the same turn keeps its creation hunk
 * alongside the later ordinary ones; requiring `every` hunk to be flagged lost
 * the note precisely there. Only the explicitly flagged hunks count, so a
 * file whose prior content is merely unknown stays unlabeled.
 */
export declare function diffNote(diffs: readonly ProducedFileDiff[], hunks: readonly NativeDiffHunk[], deleted?: boolean): DiffNote;
/**
 * The message a comparison with nothing to draw shows. A file removed by a
 * command has no content left, which is a different fact from a change whose
 * two sides could not be reconstructed — so it keeps its own explanation
 * instead of the generic one.
 * @param deleted - whether the change removed the file.
 * @param deletedHint - copy for a command-deleted file.
 * @param missing - copy for a change that cannot be reconstructed.
 * @returns the copy to show.
 */
export declare function missingMessage(deleted: boolean, deletedHint: string, missing: string): string;
/** Recorded coordinates by the call that applied them. */
export type HunkAnchorLookup = ReadonlyMap<string, readonly HunkAnchor[]>;
/**
 * Convert recorded comparisons into dsh's served hunk shape.
 * @param diffs - the recorded before/after snapshots for one file.
 * @param contextLines - unchanged lines kept on each side of a change.
 * @param anchors - recorded absolute coordinates by call id, when known.
 * @returns the hunks to render, in order.
 */
export declare function toNativeHunks(diffs: readonly ProducedFileDiff[], contextLines?: number, anchors?: HunkAnchorLookup | undefined): NativeDiffHunk[];
/**
 * Whether two hunk lists describe the same change set.
 *
 * Every producer rebuilds these arrays on each conversation snapshot — the tab
 * re-derives a session per event, and the re-stamping in `appendMutation`
 * spreads each hunk into a fresh object — so object identity does not survive a
 * render even when nothing about the change moved. Comparing the fields
 * {@link toNativeHunks} actually reads is what lets a memoized comparison keep
 * its identity (and skip re-highlighting) across a streaming turn.
 *
 * `mutation` and `seq` are deliberately ignored: they order settlements, and the
 * hunks drawn for a file do not depend on them.
 * @param previous - the cached list.
 * @param next - the list this render produced.
 * @returns true when both would render identically.
 */
export declare function sameDiffs(previous: readonly ProducedFileDiff[], next: readonly ProducedFileDiff[]): boolean;
/** Serialize recorded hunks as one plain-text unified diff. */
export declare function nativeDiffText(hunks: readonly NativeDiffHunk[]): string;
//# sourceMappingURL=diff-hunks.d.ts.map