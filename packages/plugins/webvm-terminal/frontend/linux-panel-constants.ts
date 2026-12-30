// Private constants for the useLinuxVM hook (its sole importer): the bash
// scripts written into the VM's DataDevice and the terminal's UI text/steps.
import { CLI_NAMES } from '@repo/cli-core/cli-name';
import type { LoadingStep } from './linux-panel-types';

// The wrapper behind `hydraos` and `brokkr` sends a BROKKR_CMD marker to the terminal, then waits for the browser
// to leave the command's stdout, stderr and exit status as files on the /brokkr DataDevice.
export const CLI_WRAPPER_SCRIPT = `#!/bin/bash
# Each argument is base64-encoded: the base64 alphabet needs no JSON escaping, so
# quotes, backslashes, newlines, and other control characters survive intact.
ARGS_JSON="["
FIRST=true
for arg in "$@"; do
  encoded=$(printf '%s' "$arg" | base64 | tr -d '\\n')
  if [ "$FIRST" = true ]; then
    ARGS_JSON="\${ARGS_JSON}\\"$encoded\\""
    FIRST=false
  else
    ARGS_JSON="\${ARGS_JSON},\\"$encoded\\""
  fi
done
ARGS_JSON="\${ARGS_JSON}]"

BROKKR_TTY="\${BROKKR_TTY:-/dev/tty}"
BROKKR_RESULT_DIR="\${BROKKR_RESULT_DIR:-/brokkr}"
# A DataDevice file can be neither overwritten nor deleted, so each run needs
# result names that no earlier run has used.
while :; do
  ID="c$$r$RANDOM$RANDOM"
  [ -e "$BROKKR_RESULT_DIR/$ID.out" ] || [ -e "$BROKKR_RESULT_DIR/$ID.err" ] || [ -e "$BROKKR_RESULT_DIR/$ID.rc" ] || break
done
OUT_TTY=false; [ -t 1 ] && OUT_TTY=true
ERR_TTY=false; [ -t 2 ] && ERR_TTY=true

# The marker goes to the terminal, never to stdout: a redirect or pipe must
# receive the command's output, not the request.
printf '\\0BROKKR_CMD:{"id":"%s","name":"%s","args64":%s,"tty":{"stdout":%s,"stderr":%s}}\\0' \\
  "$ID" "\${CLI_NAME:-${CLI_NAMES[0]}}" "$ARGS_JSON" "$OUT_TTY" "$ERR_TTY" > "$BROKKR_TTY"

# The browser writes .rc last, so both streams are complete once it exists.
while [ ! -e "$BROKKR_RESULT_DIR/$ID.rc" ]; do sleep 0.1; done
cat "$BROKKR_RESULT_DIR/$ID.out"
cat "$BROKKR_RESULT_DIR/$ID.err" >&2
exit "$(cat "$BROKKR_RESULT_DIR/$ID.rc")"
`;

export const BROKKR_BASHRC = `export PS1='\\[\\e[32m\\]user\\[\\e[0m\\]@\\[\\e[34m\\]webvm\\[\\e[0m\\]:\\[\\e[33m\\]\\w\\[\\e[0m\\]\\$ '
export HYDRAOS_BRIDGE=1

# DataDevice files aren't executable — wrap as functions; CLI_NAME tells the CLI which name was typed
${CLI_NAMES.map((name) => `${name}() {\n  CLI_NAME=${name} bash /brokkr/brokkr "$@"\n}\n`).join('')}export -f ${CLI_NAMES.join(' ')}

export HISTFILE=/home/user/.bash_history
# Seed history once so the up-arrow suggests the CLI on first launch. Guarded:
# the IDB overlay persists the home dir across sessions, so an unconditional
# append would stack a duplicate entry on every login.
[ -f "$HISTFILE" ] || echo "hydraos" > "$HISTFILE"

if [ -z "$BROKKR_WELCOMED" ]; then
  export BROKKR_WELCOMED=1
  echo ""
  echo "  CLI is ready. Type 'hydraos --help' for commands."
  echo ""
fi
`;

export const TERMINAL_BANNER = [
  '\x1b[33m+------------------------------------------+\x1b[0m',
  '\x1b[33m|              Linux Terminal              |\x1b[0m',
  '\x1b[33m+------------------------------------------+\x1b[0m',
  '',
  'Starting Debian Linux...\n',
];

export const SPINNER_VERBS = [
  'Tinkering',
  'Newspapering',
  'Doodling',
  'Rummaging',
  'Pondering',
  'Scribbling',
  'Juggling',
  'Spelunking',
  'Wrangling',
  'Percolating',
  'Snooping',
  'Concocting',
  'Marinating',
  'Fumbling',
  'Daydreaming',
];

export function randomSpinnerVerb(): string {
  return SPINNER_VERBS[Math.floor(Math.random() * SPINNER_VERBS.length)];
}

export const INITIAL_LOADING_STEPS: LoadingStep[] = [
  { id: 'script', label: 'Loading CheerpX runtime', status: 'pending' },
  { id: 'xterm', label: 'Initializing terminal', status: 'pending' },
  { id: 'devices', label: 'Setting up disk image', status: 'pending' },
  { id: 'vm', label: 'Starting Linux kernel', status: 'pending' },
  { id: 'shell', label: 'Launching shell', status: 'pending' },
];
