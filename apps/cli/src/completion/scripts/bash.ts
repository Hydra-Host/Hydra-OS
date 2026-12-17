import { CLI_NAMES } from '@repo/cli-core/cli-name';

export const BASH_SCRIPT = `# hydraos bash completion
_hydraos_complete() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  # Build the args array with default IFS — array slicing misbehaves under IFS=$'\\n'.
  local -a _hydraos_input
  _hydraos_input=("\${COMP_WORDS[@]:1:COMP_CWORD}")
  local IFS=$'\\n'
  local _hydraos_candidates
  _hydraos_candidates=$("\${COMP_WORDS[0]}" __complete -- "\${_hydraos_input[@]}" 2>/dev/null)
  COMPREPLY=($(compgen -W "$_hydraos_candidates" -- "$cur"))
}
complete -o default -F _hydraos_complete ${CLI_NAMES.join(' ')}
`;
