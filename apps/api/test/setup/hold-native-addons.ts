// A worker thread unloads a native addon when it ends, and bcrypt registers itself only on the first load in a
// process: a thread that loads it while its last holder ends fails with "Module did not self-register".
export async function setup(): Promise<void> {
  await import('bcrypt');
}
