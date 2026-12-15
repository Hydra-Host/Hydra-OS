export function loadEnvFileIfReadable(path?: string): void {
  try {
    process.loadEnvFile(path);
  } catch {
    // The hub's environment sets its variables: a .env that is absent or unreadable is skipped, as dotenv skipped it.
  }
}

loadEnvFileIfReadable();
