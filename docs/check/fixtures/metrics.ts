// Your metrics client.
export declare const metrics: {
    increment: (name: string, labels: Record<string, string>) => void;
    gauge: (name: string, value: number, labels: Record<string, string>) => void;
};
