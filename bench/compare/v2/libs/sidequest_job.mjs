// The job class of the Sidequest adapter: Sidequest finds a job by its class and the module that exports it. The inline
// runner runs it in this process, with the handler of the run.
import { Job } from 'sidequest';

/** @type {(lane: string, payload: any) => Promise<void>} */
let handler = async () => {};

/** @param {typeof handler} func */
export function setHandler(func) {
    handler = func;
}

export class BenchJob extends Job {
    /**
     * @param {{ lane: string }} payload
     * @returns {Promise<void>}
     */
    run(payload) {
        return handler(payload.lane, payload);
    }
}
