// Client-facing copy shared by admin-api and the hydra-infra plugin so the two bulk decommission paths answer alike.
export const BULK_DECOMMISSION_BATCH_FAILURE_MESSAGE =
  'Bulk decommissioning failed. Retry, or decommission the devices one at a time.';

export const BULK_DECOMMISSION_FAILURE_MESSAGE =
  'Decommissioning failed. Retry, or decommission the device on its own.';
