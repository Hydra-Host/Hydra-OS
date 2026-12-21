export const LIFECYCLE_QUEUE_NAME = 'lifecycle';
// Zone controller side collection queue (apps/zctrl BULLMQ_COLLECTION_QUEUE_NAME default). enrich's
// collection.run jobs land here, keyed by the same zone-UUID prefix as the lifecycle queue.
export const COLLECTION_QUEUE_NAME = 'collection';

export { RESULTS_QUEUE_NAME, SHARED_RESULTS_QUEUE_PREFIX as RESULTS_PREFIX } from '@repo/hub-zctrl-protocol';

// Offloaded job.result payload, written by the zone controller through its zone-prefixed client and
// deleted by the hub after the job is consumed (24h TTL backstop on the zone controller side).
export const resultsWorkDataKey = (zonePrefix: string, refId: string) => `${zonePrefix}:results:work:data:${refId}`;
