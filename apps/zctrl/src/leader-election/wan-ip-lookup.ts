import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

const REQUEST_TIMEOUT_MS = 3_000;

// localAddress pins the egress to the NIC under test: the kernel may otherwise leave by another default route
function fetchIp(checkUrl: string, localAddress: string): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    let url: URL;
    try {
      url = new URL(checkUrl);
    } catch {
      resolve(null);
      return;
    }
    if (url.protocol !== 'https:') {
      resolve(null);
      return;
    }
    const req = httpsRequest(url, { method: 'GET', family: 4, localAddress, timeout: REQUEST_TIMEOUT_MS }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve(null);
        return;
      }
      res.setEncoding('utf-8');
      let body = '';
      res.on('data', (chunk: string) => {
        body += chunk;
      });
      res.on('end', () => resolve(isIP(body.trim()) === 4 ? body.trim() : null));
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.end();
  });
}

// first check url that answers with an IPv4 wins
export async function lookupWanIp(checkUrls: string[], localAddress: string): Promise<string | null> {
  for (const checkUrl of checkUrls) {
    const ip = await fetchIp(checkUrl, localAddress);
    if (ip) return ip;
  }
  return null;
}
