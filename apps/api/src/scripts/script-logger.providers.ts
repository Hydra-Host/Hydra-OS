import { Provider } from '@nestjs/common';

import { ContextService } from 'src/common/context/context.service';
import { prefixesForLoggers } from 'src/common/decorators/logger.decorator';
import { LoggerService } from 'src/logger/logger.service';

// tsx/esbuild emits no design:paramtypes, so every provider must use explicit useFactory + inject (order matching the constructor) — a reflected param deadlocks bootstrap with a silent exit 0.
export const loggerToken = (name: string): string => `LoggerService${name}`;

class StderrLogger extends LoggerService {
  private prefix = 'script';
  override setContext(context: string): this {
    this.prefix = context;
    return this;
  }
  private emit(message: string, extra = ''): void {
    process.stderr.write(`[${this.prefix}] ${message}${extra}\n`);
  }
  override log(message: string): void {
    this.emit(message);
  }
  override warn(message: string): void {
    this.emit(message);
  }
  override error(message: string, trace?: string): void {
    this.emit(message, trace ? ` ${trace}` : '');
  }
  override debug(message: string): void {
    this.emit(message);
  }
  override verbose(message: string): void {
    this.emit(message);
  }
  // Base onModuleDestroy writes to stdout on app.close(), which would corrupt the output of a script
  override async onModuleDestroy(): Promise<void> {}
}

export function scriptLoggerProviders(): Provider[] {
  return prefixesForLoggers.map((prefix) => ({
    provide: loggerToken(prefix),
    useFactory: (ctx: ContextService) => new StderrLogger(ctx).setContext(prefix),
    inject: [ContextService],
  }));
}
