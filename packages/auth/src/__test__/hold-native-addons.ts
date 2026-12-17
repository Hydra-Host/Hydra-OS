// API, admin-api and auth Vitest configs load this to keep bcrypt registered while worker threads exit.
export async function setup(): Promise<void> {
  await import('bcrypt');
}
