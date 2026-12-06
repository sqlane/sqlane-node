/**
 * @param {{ store: import('./store/store.js').Store }} params
 * @returns {Pick<import('./sqlane.js').SqlaneSchedules, 'get' | 'list'>}
 */
export declare function createScheduleReads({ store }: {
    store: import('./store/store.js').Store;
}): Pick<import('./sqlane.js').SqlaneSchedules, 'get' | 'list'>;
