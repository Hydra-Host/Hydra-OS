import { CLI_NAMES } from '@repo/cli-core/cli-name';

export const ZSH_SCRIPT = `# hydraos zsh completion
_hydraos_complete() {
  # words[1] is the program name; skip it. words[CURRENT] is the partial.
  local -a input=("\${(@)words[2,CURRENT]}")
  local -a candidates=("\${(@f)$("\${words[1]}" __complete -- "\${input[@]}" 2>/dev/null)}")
  compadd -a candidates
}
compdef _hydraos_complete ${CLI_NAMES.join(' ')}
`;
