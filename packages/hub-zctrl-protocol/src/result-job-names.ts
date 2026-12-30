export const RESULT_JOB_NAME = {
  JOB_RESULT: 'job.result',
  JOB_COMPLETED: 'job.completed',
  DISCOVERY_COMPLETE: 'discovery.complete',
  DEVICE_HEALTH: 'device_health',
  DEVICE_PHONE_HOME: 'device.phone_home',
  RENDER_REQUEST: 'render.request',
  SECRET_REVEALED: 'secret.revealed',
  AGENT_SESSION: 'agent.session',
} as const;

export type ResultJobName = (typeof RESULT_JOB_NAME)[keyof typeof RESULT_JOB_NAME];
