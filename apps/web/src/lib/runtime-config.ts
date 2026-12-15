interface RuntimeEnv {
  DOCS_URL?: string;
  STACKS_ENABLED?: string;
}

declare global {
  interface Window {
    __ENV__?: Readonly<RuntimeEnv>;
  }
}

const runtimeEnv: RuntimeEnv = (typeof window !== 'undefined' && window.__ENV__) || {};

export function getDocsUrl(): string {
  return runtimeEnv.DOCS_URL?.trim() || 'https://brokkr.hydrahost.com/docs';
}

export function isRuntimeStacksEnabled(): boolean {
  return runtimeEnv.STACKS_ENABLED === 'true';
}
