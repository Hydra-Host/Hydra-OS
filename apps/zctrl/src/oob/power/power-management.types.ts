export interface IpmiResultLike {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: string;
}

export interface IpmiDeviceLike {
  readonly ip: string;
  readonly username: string;
  readonly password: string;
  withCipher(cipher: string | null): IpmiDeviceLike;
}

export interface IpmiDeviceFactoryLike {
  create(args: { ip: string; username: string; password: string; jobId: string }): IpmiDeviceLike;
}

export interface IpmiCipherResolverLike {
  resolveCipher(device: IpmiDeviceLike, deviceId: string | null): Promise<[boolean, string | null]>;
}

export interface IpmiPingerLike {
  ping(bmcIp: string, opts: { jobId: string }): Promise<boolean>;
  pingWithRetry(bmcIp: string, opts: { jobId: string }): Promise<boolean>;
}

export interface PowerHandlersLike {
  power(device: IpmiDeviceLike, operation: string): Promise<IpmiResultLike>;
  powerStatus(device: IpmiDeviceLike): Promise<string>;
  getBootParam(device: IpmiDeviceLike, paramId: number): Promise<IpmiResultLike>;
}

export interface IpmiRetryLike {
  performIpmiWithRetry(
    device: IpmiDeviceLike,
    operation: string,
    jobId: string,
    opts: { maxRetries: number; uefi?: boolean; persistent?: boolean },
  ): Promise<Record<string, unknown>>;
}

export interface LoggerLike {
  info(message: string, context?: { jobId?: string }): Promise<void>;
  warning(message: string, context?: { jobId?: string }): Promise<void>;
  error(message: string, context?: { jobId?: string }): Promise<void>;
}

export interface SleeperLike {
  sleep(seconds: number): Promise<void>;
}

export interface ClockLike {
  monotonic(): number;
  now(): number;
}

export interface PowerManagementDeps {
  readonly deviceFactory: IpmiDeviceFactoryLike;
  readonly cipherResolver: IpmiCipherResolverLike;
  readonly pinger: IpmiPingerLike;
  readonly powerHandlers: PowerHandlersLike;
  readonly retry: IpmiRetryLike;
  readonly logger: LoggerLike;
  readonly sleeper: SleeperLike;
  readonly clock: ClockLike;
}
