export type ProgressSnapshot = Record<string, string>;

export interface RedisPipeline {
  set(key: string, value: string | Buffer, exSeconds: number): RedisPipeline;
  publish(channel: string, message: string): RedisPipeline;
  hset(key: string, fields: Record<string, string>): RedisPipeline;
  expire(key: string, seconds: number): RedisPipeline;
  rpush(key: string, value: string | Buffer): RedisPipeline;
  exec(): Promise<unknown[]>;
}

export interface ResultPubSubMessage {
  data: string | Buffer | null | undefined;
}

export const RESULT_PUBSUB_TIMEOUT = Symbol('result-pubsub-timeout');
export type ResultPubSubTimeout = typeof RESULT_PUBSUB_TIMEOUT;

export interface ResultPubSub {
  subscribe(channel: string): Promise<void>;
  unsubscribe(channel: string): Promise<void>;
  close(): Promise<void>;
  /** innerTimeoutMs caps a single poll (elapsing returns null); outerTimeoutMs is the overall deadline — a hang past it returns RESULT_PUBSUB_TIMEOUT, on which the caller re-checks the result key. */
  getMessage(innerTimeoutMs: number, outerTimeoutMs: number): Promise<ResultPubSubMessage | null | ResultPubSubTimeout>;
}

export interface ResultPublisherRedis {
  set(key: string, value: string | Buffer, exSeconds: number): Promise<unknown>;
  get(key: string): Promise<string | Buffer | null>;
  del(key: string): Promise<unknown>;
  scan(pattern: string): Promise<string[]>;
  hgetall(key: string): Promise<ProgressSnapshot>;
  pipeline(): RedisPipeline;
  subscribePubSub(): ResultPubSub;
}
