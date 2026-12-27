/** Settled tools with their owning turns, plus seq boundaries for older logs. */
export interface NormalizedConversationSnapshot {
    readonly nodes: readonly unknown[];
    readonly placements?: ReadonlyMap<number, {
        turn: number;
        live: boolean;
    }>;
    readonly turnEnds: ReadonlyMap<number, number>;
    readonly partial: {
        readonly turn?: number;
    } | null;
    readonly runningCalls: readonly {
        readonly turn?: number;
    }[];
}
/** Read the current Chat projection or an older snapshot's compatibility slice. */
export declare function normalizeSnapshot(snapshot: unknown): NormalizedConversationSnapshot | undefined;
//# sourceMappingURL=snapshot-compat.d.ts.map