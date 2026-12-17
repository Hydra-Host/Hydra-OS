export function existsSync(): boolean {
  return false;
}
export function mkdirSync(): void {}
export function readFileSync(): string {
  return '{}';
}
export function writeFileSync(): void {}
export function appendFileSync(): void {}
export function unlinkSync(): void {}
export function readdirSync(): never[] {
  return [];
}
export function renameSync(): void {}
export function rmSync(): void {}
export default {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  unlinkSync,
  readdirSync,
  renameSync,
  rmSync,
};
