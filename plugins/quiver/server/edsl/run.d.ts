declare function task<T>(name: string, body: () => Generator<Op<unknown>, T, unknown>): Generator<Op<unknown>, T, unknown>
declare function log(...values: unknown[]): void
