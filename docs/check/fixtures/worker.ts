// The runner of a worker process, as the examples name it.
import { createRunner } from '@sqlane/core';
import { sqlane } from './sqlane.js';

export const runner = createRunner({ sqlane, localMaxConcurrency: 10 });
