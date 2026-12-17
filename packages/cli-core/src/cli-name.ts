export const CLI_NAMES = ['hydraos', 'brokkr'] as const;
export type CliName = (typeof CLI_NAMES)[number];

let current: CliName = 'hydraos';

/** The command the user typed, so help and hints repeat it; `brokkr` installs beside `hydraos`. */
export function cliName(): CliName {
  return current;
}

/** Takes a bin path or a bare name; anything else (`index.js` under tsx or a Windows npm shim) reads as `hydraos`. */
export function setCliName(invokedAs: string | undefined): void {
  const typed = invokedAs?.split(/[\\/]/).pop();
  current = CLI_NAMES.find((name) => name === typed) ?? 'hydraos';
}
