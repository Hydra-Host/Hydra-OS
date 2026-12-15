import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';
import { getErrorMessage } from '@repo/utils';
import { REPORTTRACES_MAX_BYTES } from '@repo/zctrl-agent-protocol';

export type TraceSender = (otlpTraces: Uint8Array) => Promise<void>;

/** Diagnostics go to stderr, never the agent logger — a logger line would feed the log shipper while the trace pipeline itself is failing. */
export class RelaySpanExporter implements SpanExporter {
  constructor(private readonly sender: TraceSender) {}

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    let bytes: Uint8Array | undefined;
    try {
      bytes = ProtobufTraceSerializer.serializeRequest(spans);
    } catch (error) {
      process.stderr.write(`relay-exporter: OTLP serialization failed: ${getErrorMessage(error)}\n`);
    }
    if (bytes === undefined) {
      resultCallback({ code: ExportResultCode.FAILED });
      return;
    }
    if (bytes.byteLength > REPORTTRACES_MAX_BYTES) {
      process.stderr.write(
        `relay-exporter: dropping oversize trace batch (${bytes.byteLength} bytes > ${REPORTTRACES_MAX_BYTES} cap)\n`,
      );
      resultCallback({ code: ExportResultCode.FAILED });
      return;
    }
    this.sender(bytes).then(
      () => resultCallback({ code: ExportResultCode.SUCCESS }),
      (error: unknown) => {
        process.stderr.write(`relay-exporter: trace batch send failed: ${getErrorMessage(error)}\n`);
        resultCallback({ code: ExportResultCode.FAILED });
      },
    );
  }

  async shutdown(): Promise<void> {}

  async forceFlush(): Promise<void> {}
}
