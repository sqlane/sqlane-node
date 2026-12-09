// The output of your Prisma generator, for a schema with a model Report: the part that the examples use.
import type { PrismaMariaDb } from '@prisma/adapter-mariadb';
import type { PrismaPg } from '@prisma/adapter-pg';

type ReportDelegate = {
    create: (args: { data: { id: string } }) => Promise<{ id: string }>;
};

/** The client of an interactive transaction: its nested `$transaction` joins it */
export type TransactionClient = {
    report: ReportDelegate;
    $queryRawUnsafe: (sql: string, ...params: unknown[]) => Promise<unknown>;
    $executeRawUnsafe: (sql: string, ...params: unknown[]) => Promise<number>;
    $transaction: <R>(func: (tx: TransactionClient) => Promise<R>, options?: object) => Promise<R>;
};

export declare class PrismaClient {
    constructor(options: { adapter: PrismaPg | PrismaMariaDb });
    report: ReportDelegate;
    $queryRawUnsafe(sql: string, ...params: unknown[]): Promise<unknown>;
    $executeRawUnsafe(sql: string, ...params: unknown[]): Promise<number>;
    $transaction<R>(func: (tx: TransactionClient) => Promise<R>, options?: object): Promise<R>;
}
