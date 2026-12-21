import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';

const DEFAULT_LIMIT_DEVICES = 10;
const DEFAULT_WINDOW_MINUTES = 10;

function parseWholeNumber(raw: string | undefined, name: string, min: number, max: number, fallback: number): number {
  const trimmed = raw?.trim() ?? '';
  if (trimmed === '') return fallback;
  const parsed = z.coerce.number().int().min(min).max(max).safeParse(trimmed);
  if (!parsed.success) throw new Error(`${name} must be a whole number from ${min} to ${max}, got "${trimmed}"`);
  return parsed.data;
}

/** Unset values take the defaults; a present-but-malformed value throws at boot. A limit of 0 turns the limit off. */
@Injectable()
export class SecretRevealConfig implements OnModuleInit {
  private _limitDevices = DEFAULT_LIMIT_DEVICES;
  private _windowMinutes = DEFAULT_WINDOW_MINUTES;

  constructor(private readonly configService: ConfigService) {}

  onModuleInit(): void {
    this._limitDevices = parseWholeNumber(
      this.configService.get<string>('HYDRAOS_SECRET_REVEAL_LIMIT_DEVICES'),
      'HYDRAOS_SECRET_REVEAL_LIMIT_DEVICES',
      0,
      10_000,
      DEFAULT_LIMIT_DEVICES,
    );
    this._windowMinutes = parseWholeNumber(
      this.configService.get<string>('HYDRAOS_SECRET_REVEAL_LIMIT_WINDOW_MINUTES'),
      'HYDRAOS_SECRET_REVEAL_LIMIT_WINDOW_MINUTES',
      1,
      1440,
      DEFAULT_WINDOW_MINUTES,
    );
  }

  get limitDevices(): number {
    return this._limitDevices;
  }

  get windowMinutes(): number {
    return this._windowMinutes;
  }
}
