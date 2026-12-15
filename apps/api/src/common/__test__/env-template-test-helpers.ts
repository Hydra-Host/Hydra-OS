import { envTemplateKeys } from '@repo/utils';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from 'vitest';

export const nomadDir = resolve(__dirname, '../../../../../nomad');
export const hasTemplate = (name: string) => existsSync(resolve(nomadDir, name));
export const readTemplate = (name: string) => readFileSync(resolve(nomadDir, name), 'utf8');
export const readTemplateIfPresent = (name: string) => (hasTemplate(name) ? readTemplate(name) : '');

export const setEnvSwitch = (map: string, env: string, value: boolean) => (spec: string) =>
  spec.replace(new RegExp(`(${map}\\s*=\\s*\\{[^}]*\\b${env} = )${String(!value)}`), `$1${String(value)}`);

export function groupBody(job: string, name: string): string {
  const start = job.indexOf(`group "${name}"`);
  const next = job.indexOf('\n  group "', start + 1);
  return job.slice(start, next === -1 ? undefined : next);
}

export function expectCarriesAllReleaseKeys(template: string): void {
  const release = envTemplateKeys(readTemplate('brokkr.env.tpl'));
  const keys = envTemplateKeys(template);
  for (const key of release) {
    expect(keys.has(key), key).toBe(true);
  }
}

/** A Go program that renders a Nomad env template: `env` reads the Meta of a JSON fixture and `secret` serves its Record. */
export const GO_RENDER_MAIN = `package main

import (
	"encoding/json"
	"fmt"
	"os"
	"text/template"
)

type secret struct{ Data map[string]interface{} }

func main() {
	text, _ := os.ReadFile(os.Args[1])
	var fixture struct {
		Meta   map[string]string
		Record map[string]interface{}
	}
	if err := json.Unmarshal([]byte(os.Args[2]), &fixture); err != nil {
		panic(err)
	}
	funcs := template.FuncMap{
		"env": func(name string) string { return fixture.Meta[name] },
		"toJSON": func(value interface{}) (string, error) {
			out, err := json.Marshal(value)
			return string(out), err
		},
		"secret": func(path string) *secret {
			if fixture.Record == nil {
				return nil
			}
			return &secret{Data: map[string]interface{}{"data": fixture.Record}}
		},
	}
	tpl, err := template.New("t").Funcs(funcs).Parse(string(text))
	if err != nil {
		panic(err)
	}
	if err := tpl.Execute(os.Stdout, nil); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
`;

/** A fixture datacenter for the offline render of the hub job. CI/CD passes the real list as infra_svc_datacenters. */
export const HUB_JOB_DC = '7/161/51';

export interface HubJobRender<Job = { Meta: Record<string, string> }> {
  status: number | null;
  stderr: string;
  job?: Job;
}

/** Parses a hub job file (default nomad/hub.hcl) with `nomad job run -output`, offline. Never throws on a failed parse. */
export function renderHubJob<Job = { Meta: Record<string, string> }>(
  env: string,
  { file = 'nomad/hub.hcl', varFile = `nomad/nomadvars/${env}.nomadvars`, vars = [] as string[] } = {},
): HubJobRender<Job> {
  const result = spawnSync(
    'nomad',
    [
      'job',
      'run',
      '-output',
      `-var-file=${varFile}`,
      `-var=hh_env=${env}`,
      '-var=service_img=hub:test',
      '-var=admin_img=admin:test',
      `-var=infra_svc_datacenters=["${HUB_JOB_DC}"]`,
      ...vars.map((variable) => `-var=${variable}`),
      file,
    ],
    { cwd: resolve(nomadDir, '..'), encoding: 'utf8' },
  );
  return {
    status: result.status,
    stderr: result.stderr,
    ...(result.status === 0 ? { job: (JSON.parse(result.stdout) as { Job: Job }).Job } : {}),
  };
}

/** The job meta of the hub job for one env; fails the test when the parse fails. */
export function renderHubJobMeta(env: string, vars: string[] = []): Record<string, string> {
  const rendered = renderHubJob(env, { vars });

  expect(rendered.status, rendered.stderr).toBe(0);
  return rendered.job?.Meta ?? {};
}
