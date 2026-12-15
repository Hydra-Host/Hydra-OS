export type AckTransition = 'done' | 'advance' | 'dup' | 'error';

export function classifyAckTransition(ackBlock: number, nextBlock: number, pendingComplete: boolean): AckTransition {
  if (ackBlock === nextBlock) {
    return pendingComplete ? 'done' : 'advance';
  }
  if (ackBlock < nextBlock) {
    return 'dup';
  }
  return 'error';
}
