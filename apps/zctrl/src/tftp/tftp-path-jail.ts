import { posix as posixPath } from 'node:path';

// posix.normalize keeps a trailing slash that os.path.normpath strips — strip it so the `startsWith(normalized + sep)` jail check is correct; abspath === root must NOT count as inRoot.
export function resolveTftpPath(root: string, filename: string): { abspath: string; inRoot: boolean } {
  const fullPath = filename.startsWith(root) ? filename : posixPath.join(root, filename.replace(/^\/+/, ''));
  const abspath = posixPath.resolve(fullPath);
  let normalizedRoot = posixPath.normalize(root);
  if (normalizedRoot.length > 1 && normalizedRoot.endsWith(posixPath.sep)) {
    normalizedRoot = normalizedRoot.slice(0, -1);
  }
  const inRoot = abspath.startsWith(normalizedRoot + posixPath.sep);
  return { abspath, inRoot };
}
