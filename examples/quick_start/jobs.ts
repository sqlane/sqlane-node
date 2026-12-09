import { defineLane } from '@sqlane/core';

export const sendReceipt = defineLane<{ orderId: number }>({
    name: 'send_receipt',
    maxAttempts: 5,
    timeout: '1m',
});
