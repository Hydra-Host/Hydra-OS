export interface BlockingTask {
  name: string;
  run(jobId: string): Promise<void>;
}

export interface BackgroundService {
  name: string;
  start(jobId: string): Promise<void> | void;
  stop(jobId: string): Promise<void> | void;
}
