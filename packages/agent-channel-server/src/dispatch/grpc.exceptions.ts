import type { ProgressSnapshot } from './progress-snapshot';

export const AGENT_NOT_CONNECTED_ERROR_NAME = 'AgentNotConnected';
export const AGENT_NOT_RESPONSIVE_ERROR_NAME = 'AgentNotResponsive';
export const AGENT_VERSION_MISMATCH_ERROR_NAME = 'AgentVersionMismatch';
export const DISPATCH_META_PUBLISH_FAILED_CODE = 'META_PUBLISH_FAILED';

/** Error names the dispatcher raises before it enqueues a job, so nothing reached the agent. A session
 * torn down after the enqueue also raises AgentNotConnected; callers that need the difference must tell them apart. */
export const DISPATCH_PRE_ENQUEUE_ERROR_NAMES: readonly string[] = [
  AGENT_NOT_CONNECTED_ERROR_NAME,
  AGENT_NOT_RESPONSIVE_ERROR_NAME,
  AGENT_VERSION_MISMATCH_ERROR_NAME,
];

export class AgentNotConnected extends Error {
  readonly device_id: string;

  constructor(device_id: string) {
    super(`no local gRPC session for device ${device_id}`);
    this.name = AGENT_NOT_CONNECTED_ERROR_NAME;
    this.device_id = device_id;
  }
}

export class AgentNotResponsive extends Error {
  readonly device_id: string;
  readonly queue_depth: number;

  constructor(device_id: string, queue_depth: number) {
    super(`agent session for device ${device_id} is not draining (queue_depth=${queue_depth})`);
    this.name = AGENT_NOT_RESPONSIVE_ERROR_NAME;
    this.device_id = device_id;
    this.queue_depth = queue_depth;
  }
}

export class DispatchTimeout extends Error {
  constructor(message?: string) {
    super(message ?? 'dispatch timeout');
    this.name = 'DispatchTimeout';
  }
}

export class DispatchStalled extends DispatchTimeout {
  readonly work_id: string;
  readonly last_progress: ProgressSnapshot | null;
  readonly stall_seconds: number;

  constructor(
    work_id: string,
    last_progress: ProgressSnapshot | null,
    stall_seconds: number,
    message = `dispatch stalled for work ${work_id} after ${stall_seconds}s without progress`,
  ) {
    super(message);
    this.name = 'DispatchStalled';
    this.work_id = work_id;
    this.last_progress = last_progress;
    this.stall_seconds = stall_seconds;
  }
}

export class DispatchCancelled extends Error {
  constructor(message?: string) {
    super(message ?? 'dispatch cancelled');
    this.name = 'DispatchCancelled';
  }
}

export class DispatchFailed extends Error {
  readonly code: string;
  readonly inner_message: string;
  readonly details: string | null;

  constructor(code: string, message: string, details: string | null = null) {
    super(`${code}: ${message}`);
    this.name = 'DispatchFailed';
    this.code = code;
    this.inner_message = message;
    this.details = details;
  }
}

export class AgentVersionMismatch extends Error {
  readonly device_id: string;
  readonly actual: string;
  readonly expected: string;

  constructor(device_id: string, actual: string, expected: string) {
    super(
      `agent on device ${device_id} reports version ${JSON.stringify(actual)}; the zone controller expects ${JSON.stringify(expected)}`,
    );
    this.name = AGENT_VERSION_MISMATCH_ERROR_NAME;
    this.device_id = device_id;
    this.actual = actual;
    this.expected = expected;
  }
}
