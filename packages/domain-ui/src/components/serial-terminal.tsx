// Consumers compile this source in their own project, which has no declaration for the stylesheet import.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- an ambient declaration has no import form
/// <reference path="../css.d.ts" />
import type { JobLogEntry } from '@repo/api-client';
import { cn } from '@repo/ui/utils';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef } from 'react';

const TERMINAL_OPTIONS = {
  convertEol: true,
  disableStdin: true,
  fontSize: 12,
  fontFamily: 'ui-monospace, monospace',
  scrollback: 50_000,
  theme: { background: '#0b0e14', foreground: '#d7dce5' },
};

export interface SerialTerminalProps {
  entries: readonly JobLogEntry[];
  ariaLabel: string;
  /** The console's own width; the rows follow the pane height. */
  columns: number;
  className?: string;
}

function sameLine(entry: JobLogEntry | undefined, written: JobLogEntry): boolean {
  return entry !== undefined && entry.id === written.id && entry.timestamp === written.timestamp;
}

export function SerialTerminal({ entries, ariaLabel, columns, className }: SerialTerminalProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const writtenRef = useRef(0);
  const firstWrittenRef = useRef<JobLogEntry | undefined>(undefined);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;
    const terminal = new Terminal({ ...TERMINAL_OPTIONS, cols: columns });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host);
    terminalRef.current = terminal;
    writtenRef.current = 0;
    firstWrittenRef.current = undefined;
    const fitRows = () => {
      const size = fit.proposeDimensions();
      if (size !== undefined && size.rows > 0) terminal.resize(columns, size.rows);
    };
    fitRows();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(fitRows, 100);
    });
    observer.observe(host);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      terminalRef.current = null;
      terminal.dispose();
    };
  }, [columns]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (terminal === null) return;
    const firstWritten = firstWrittenRef.current;
    // a remounted tail holds fewer lines, and prepended older lines change the first one; both rewrite
    if (entries.length < writtenRef.current || (firstWritten !== undefined && !sameLine(entries[0], firstWritten))) {
      terminal.reset();
      writtenRef.current = 0;
    }
    for (const entry of entries.slice(writtenRef.current)) terminal.writeln(entry.message);
    writtenRef.current = entries.length;
    firstWrittenRef.current = entries[0];
  }, [entries]);

  return <div ref={hostRef} role="log" aria-label={ariaLabel} className={cn('min-h-0 overflow-x-auto', className)} />;
}
