/** The message of a wake of all lanes: every process probes all its lanes */
export declare const ANY_LANE = "*";
export type HintChannel = {
    /**
     * Fire-and-forget: never throws, never waits.
     */
    publish: (lane: string) => void;
    listen: (onMessage: (lane: string) => void) => Promise<void>;
    /**
     * Stops listening; the publishes go on.
     */
    unlisten: () => Promise<void>;
    /**
     * Stops listening and publishing; drops the pending messages.
     */
    stop: () => Promise<void>;
};
/**
 * @typedef {object} HintChannel
 * @property {(lane: string) => void} publish Fire-and-forget: never throws, never waits.
 * @property {(onMessage: (lane: string) => void) => Promise<void>} listen
 * @property {() => Promise<void>} unlisten Stops listening; the publishes go on.
 * @property {() => Promise<void>} stop Stops listening and publishing; drops the pending messages.
 */
/**
 * @param {object} params
 * @param {import('./types.js').Hint | null} params.hint
 * @param {string} params.channel
 * @param {(operation: import('./types.js').ErrorOperation, error: unknown) => void} params.reportError
 * @returns {HintChannel}
 */
export declare function createHintChannel({ hint, channel, reportError }: {
    hint: import('./types.js').Hint | null;
    channel: string;
    reportError: (operation: import('./types.js').ErrorOperation, error: unknown) => void;
}): HintChannel;
