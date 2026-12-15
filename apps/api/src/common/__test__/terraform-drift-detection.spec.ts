// Proves that the shared Drift Detect job is opted in and that the task it calls plans terraform/.
// Reads .gitlab-ci.yml and taskfiles/common-stub.yml, both absent from the public tree.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(__dirname, '../../../../..');
const pipelinePath = resolve(repoRoot, '.gitlab-ci.yml');
const stubPath = resolve(repoRoot, 'taskfiles/common-stub.yml');
const opsPath = resolve(repoRoot, 'taskfiles/ops.yml');

function blockFrom(source: string, start: number, nextSibling: RegExp): string {
  if (start === -1) return '';
  const bodyStart = source.indexOf('\n', start) + 1;
  const next = source.slice(bodyStart).search(nextSibling);
  return source.slice(start, next === -1 ? undefined : bodyStart + next);
}

const topLevelBlock = (source: string, key: string) =>
  blockFrom(source, source.search(new RegExp(`^${key}:$`, 'm')), /^\S/m);

const taskBody = (taskfile: string, name: string) =>
  blockFrom(taskfile, taskfile.indexOf(`\n  ${name}:\n`) + 1 || -1, /^ {2}\S/m);

describe.skipIf(!existsSync(pipelinePath) || !existsSync(stubPath))('terraform drift detection', () => {
  it('opts the project into the shared Drift Detect job', () => {
    const variables = topLevelBlock(readFileSync(pipelinePath, 'utf8'), 'variables');
    expect(variables).toMatch(/^ {2}HH_DRIFT_DETECT_TF: 'true'$/m);
  });

  it('gives the Drift Detect job a tf-drift task that plans terraform/ and fails on drift', () => {
    const task = taskBody(readFileSync(stubPath, 'utf8'), 'tf-drift');
    expect(task).toContain("dir: '{{.ROOT_DIR}}/terraform'");
    expect(task).toMatch(
      /(terraform plan|connect-state-move\.sh plan terraform) -detailed-exitcode .*-var-file=tfvars\/\$HH_ENV\.tfvars/,
    );
    expect(task).not.toContain('internal: true');
  });

  it('resolves the common include to the stub when HH_TASK_COMMON is unset', () => {
    expect(readFileSync(opsPath, 'utf8')).toMatch(
      /taskfile: '\{\{if and .*\}\}.*\{\{else\}\}common-stub\.yml\{\{end\}\}'/,
    );
  });
});
