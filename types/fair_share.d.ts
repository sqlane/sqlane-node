export type ShareLane = {
    name: string;
    /**
     * Its position in the order of the mounts: the order of the ties.
     */
    index: number;
    /**
     * 1–1000.
     */
    weight: number;
    /**
     * Its jobs that run in this instance.
     */
    running: number;
    /**
     * Its local limits, each shared by its lanes: its max minus its running.
     */
    limits: {
        room: number;
    }[];
    /**
     * The units that can start: locked rows, candidates, or Infinity in a plan.
     */
    available: number;
};
export type Ranked = {
    index: number;
    weight: number;
    running: number;
};
/**
 * Gives the free slots, one at a time, to the eligible lane with the lowest running / weight; ties in the order of
 * (index − base) mod size. The base is fixed for the call. Mutates running, available and the limit rooms.
 * @template T
 * @param {object} params
 * @param {ShareLane[]} params.lanes
 * @param {number} params.free The free slots of the instance.
 * @param {number} params.base The tie pointer.
 * @param {number} params.size The added lanes: the span of the tie order.
 * @param {(lane: ShareLane) => T | null} params.take The next unit of the lane; null: it has none.
 * @returns {{ chosen: T[], lastTieWinner: number | null }} `lastTieWinner`: the index of the last lane that won a
 *     slot against an equal share.
 */
export declare function fill<T>({ lanes, free, base, size, take }: {
    lanes: ShareLane[];
    free: number;
    base: number;
    size: number;
    take: (lane: ShareLane) => T | null;
}): {
    chosen: T[];
    lastTieWinner: number | null;
};
/**
 * Sorts the lanes in place, in the order of their current share, then the tie order: a plan serves a prefix of this
 * order.
 * @template {Ranked} T
 * @param {T[]} lanes
 * @param {number} base
 * @param {number} size
 * @returns {T[]} The same array.
 */
export declare function rankLanes<T extends Ranked>(lanes: T[], base: number, size: number): T[];
/**
 * Chooses among locked rows: the rows of each lane in FIFO order are its units.
 * @template {{ lane: string }} T
 * @param {object} params
 * @param {T[]} params.rows In the order of run_at, id.
 * @param {ShareLane[]} params.lanes Their `available` is set from the rows.
 * @param {number} params.free
 * @param {number} params.base
 * @param {number} params.size
 * @returns {{ chosen: T[], lastTieWinner: number | null }}
 */
export declare function chooseRows<T extends {
    lane: string;
}>({ rows, lanes, free, base, size }: {
    rows: T[];
    lanes: ShareLane[];
    free: number;
    base: number;
    size: number;
}): {
    chosen: T[];
    lastTieWinner: number | null;
};
/**
 * The lanes of the requests of a claim, with the counts and the limit rooms that the claim was given.
 * @param {{ index: number }[]} entries Of the requests, in their order: their handlers.
 * @param {import('./store/store.js').DueRequest[]} requests
 * @param {number[]} limitRooms
 * @param {(request: import('./store/store.js').DueRequest) => boolean} [keep]
 * @returns {ShareLane[]}
 */
export declare function shareLanesOfRequests(entries: {
    index: number;
}[], requests: import('./store/store.js').DueRequest[], limitRooms: number[], keep?: (request: import('./store/store.js').DueRequest) => boolean): ShareLane[];
/**
 * The last tie of a choice made in SQL: `fill()` over the claimed rows, with one more row of each lane that the claim
 * left a locked row of, under the counts and rooms that the claim was given, makes the same choice and the same ties.
 * Each lane has a row left in the replay exactly when it has one in the claim. A lane with no claimed row and a share
 * above every claimed share is left out: it never took a slot, nor tied with the lane that did.
 * @param {object} params
 * @param {{ index: number }[]} params.entries Of the requests, in their order: their handlers.
 * @param {import('./store/store.js').DueRequest[]} params.requests
 * @param {number[]} params.limitRooms
 * @param {{ lane: string }[]} params.jobs The claimed jobs.
 * @param {string[]} params.unpicked The lanes with a locked row that the claim did not take.
 * @param {number} params.base
 * @param {number} params.size
 * @returns {number | null}
 */
export declare function replayTie({ entries, requests, limitRooms, jobs, unpicked, base, size }: {
    entries: {
        index: number;
    }[];
    requests: import('./store/store.js').DueRequest[];
    limitRooms: number[];
    jobs: {
        lane: string;
    }[];
    unpicked: string[];
    base: number;
    size: number;
}): number | null;
/**
 * Leaves out of a claim the local limits with room for all its free slots: they cannot bind in it. Without a
 * binding limit, the claim takes its rows in one order (`pickSql` of the PostgreSQL store), not one at a time.
 * @param {import('./store/store.js').DueRequest[]} requests Their `limits`, indexes into the rooms, are rewritten.
 * @param {number[]} rooms Of each limit of the claim.
 * @param {number} free
 * @returns {number[]} The rooms of the limits kept.
 */
export declare function bindingLimits(requests: import('./store/store.js').DueRequest[], rooms: number[], free: number): number[];
/**
 * The share of each lane of `free` slots, from the water level: the level L where the lanes hold
 * Σ min(available, max(0, L × weight − running)) = free slots. A lane's `available` is its maxJobs, within the rooms
 * of its local limits; a limit that several lanes share is not split between them, so its lanes' shares may be above
 * fill()'s, and the others' below. Without such a limit, fill() gives each lane at most its share rounded up. The level
 * is exact: one sweep over the points where a lane starts and stops filling, in order. O(lanes × log lanes).
 * @param {{ weight: number, running: number, available: number }[]} lanes
 * @param {number} free
 * @returns {number[]} The share of each lane: a real number, from 0 to its `available`.
 */
export declare function waterShares(lanes: {
    weight: number;
    running: number;
    available: number;
}[], free: number): number[];
/**
 * Caps the rows of each lane of a claim at twice its share of the free slots, rounded up, at least one: its share of
 * the water level (waterShares()), under the same counts and weights. The cap is at least the slots that fill() gives
 * the lane, but for limits shared by lanes: the choice of a claim does not change while each lane has the rows of its
 * cap. A claim then locks about twice its free slots, not the free slots in each lane. A lane with fewer due jobs
 * than its cap leaves its slots to the others' extra rows, up to their own share again; the dispatcher claims the
 * slots still free in the same turn, for the lanes that used up their caps (claimAndStartPlain). A lane with fair
 * groups keeps its maxJobs: its groups share it.
 * @param {object} params
 * @param {import('./store/store.js').DueRequest[]} params.requests Their `maxJobs` are lowered.
 * @param {number[]} params.limitRooms
 * @param {number} params.free
 */
export declare function capToShares({ requests, limitRooms, free }: {
    requests: import('./store/store.js').DueRequest[];
    limitRooms: number[];
    free: number;
}): void;
