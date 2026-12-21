// the SOL specs mock node:child_process and node:fs for code inside @repo/ipmi, and a mock does not reach a package
// that Node loads from dist
export const KEEP_SOURCE = ['@repo/ipmi'];
