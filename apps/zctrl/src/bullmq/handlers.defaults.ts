import { LOCK_LOST_REDELAY_SECONDS } from './bullmq.types';
import type {
  BullmqProcessorConfig,
  LifecycleNotifications,
  LifecyclePlanFailure,
  LockWaitCache,
} from './handlers.types';

export const DEFAULT_LOCK_WAIT_CACHE: LockWaitCache = {
  get: async () => null,
  set: async () => undefined,
  delete: async () => 0,
};
export const DEFAULT_PLAN_FAILURE: LifecyclePlanFailure = {
  failPlan: async () => undefined,
};
export const DEFAULT_NOTIFICATIONS: LifecycleNotifications = {
  notifyStepTransition: async () => undefined,
};
export const DEFAULT_PROCESSOR_CONFIG: BullmqProcessorConfig = {
  lockWaitWarningSeconds: 60,
  lockWaitHardCapSeconds: 0,
  lockLostRedelaySeconds: LOCK_LOST_REDELAY_SECONDS,
  agentWaitHardCapSeconds: 0,
  agentLossGraceSeconds: 0,
};
