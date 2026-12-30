export interface EnvFileLoader {
  loadEnvFile(path?: string): void;
}

export function loadEnvFileIfReadable(loader: EnvFileLoader, path?: string): boolean {
  try {
    loader.loadEnvFile(path);
    return true;
  } catch {
    return false;
  }
}
