// The job of every library: a 1 kB payload; the handler waits 1 ms. It does no CPU work, so a worker's CPU is the
// library's own. A ceiling pass (matrix.mjs --empty-job, --payload-bytes 0) runs an empty handler on the smallest
// payload the harness can count: { id, lane, at }.
import { setTimeout as sleep } from 'node:timers/promises';

export const PAYLOAD_BYTES = 1024;
export const IO_MS = 1;
const PAD = 'x'.repeat(PAYLOAD_BYTES);

/** @returns {number} Now, in µs since the epoch: one clock for all the containers of the host. */
export const nowUs = () => Math.round((performance.timeOrigin + performance.now()) * 1000);

/**
 * @param {number} id
 * @param {string} lane
 * @param {number} atUs When the producer was due to send it: the latency counts the producer's lag too.
 * @param {number} [bytes] Its size, up to PAYLOAD_BYTES (the default); 0, no padding at all (about 50 bytes).
 * @returns {{ id: number, lane: string, at: number, pad?: string }} About `bytes` of JSON.
 */
export function payload(id, lane, atUs, bytes = PAYLOAD_BYTES) {
    if (bytes === 0) {
        return { id, lane, at: atUs };
    }

    const head = JSON.stringify({ id, lane, at: atUs, pad: '' }).length;

    return { id, lane, at: atUs, pad: PAD.slice(0, Math.max(0, bytes - head)) };
}

/**
 * @param {number} [ioMs] IO_MS by default; 0, an empty handler: no wait, no timer.
 * @returns {Promise<void> | undefined} The handler's work: a wait of ioMs.
 */
export function work(ioMs = IO_MS) {
    return ioMs === 0 ? undefined : sleep(ioMs);
}

/**
 * Latencies, in buckets 2% wide: windows of many processes merge by adding their counts.
 */
export class Histogram {
    static BASE = Math.log(1.02);

    /** @type {Map<number, number>} */
    counts = new Map();

    /** @param {number} us */
    add(us) {
        const bucket = Math.floor(Math.log(Math.max(1, us)) / Histogram.BASE);

        this.counts.set(bucket, (this.counts.get(bucket) ?? 0) + 1);
    }

    /** @returns {Record<string, number>} */
    toJSON() {
        return Object.fromEntries(this.counts);
    }

    /**
     * @param {Record<string, number>[]} parts
     * @param {number} fraction
     * @returns {number} The percentile in ms (the upper edge of its bucket), NaN without values.
     */
    static percentile(parts, fraction) {
        /** @type {Map<number, number>} */
        const merged = new Map();

        for (const part of parts) {
            for (const [bucket, count] of Object.entries(part)) {
                merged.set(Number(bucket), (merged.get(Number(bucket)) ?? 0) + count);
            }
        }

        let total = 0;

        for (const count of merged.values()) {
            total += count;
        }

        if (!total) {
            return Number.NaN;
        }

        let seen = 0;

        for (const bucket of [...merged.keys()].toSorted((a, b) => a - b)) {
            seen += /** @type {number} */ (merged.get(bucket));

            if (seen >= fraction * total) {
                return Math.exp((bucket + 1) * Histogram.BASE) / 1000;
            }
        }

        return Number.NaN;
    }
}
