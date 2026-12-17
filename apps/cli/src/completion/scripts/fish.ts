import { CLI_NAMES } from '@repo/cli-core/cli-name';

export const FISH_SCRIPT = `# hydraos fish completion
function __hydraos_complete
  set -l tokens (commandline -opc)
  set -l partial (commandline -ct)
  # The first token is the program name: call it, then drop it and append the partial (possibly empty).
  set -l cmd $tokens[1]
  set -e tokens[1]
  $cmd __complete -- $tokens $partial 2>/dev/null
end
${CLI_NAMES.map((name) => `complete -c ${name} -f -a "(__hydraos_complete)"`).join('\n')}
`;
