import type { RedfishHttpResponse, RedfishRequestParams, RedfishRequester } from '../vendor/base/base.js';

// serves each successful GET once while a session loads, so discovery's re-reads and the identity probe share one read
export class SessionReadCache {
  private readonly responses = new Map<string, RedfishHttpResponse>();
  private sealed = false;

  constructor(private readonly inner: RedfishRequester) {}

  async request(params: RedfishRequestParams): Promise<RedfishHttpResponse> {
    if (this.sealed) return this.inner(params);
    if (params.method.toUpperCase() !== 'GET') {
      this.responses.clear();
      return this.inner(params);
    }
    const cached = this.responses.get(params.url);
    if (cached !== undefined) return cached;
    const response = await this.inner(params);
    if (response.status >= 200 && response.status < 300) this.responses.set(params.url, response);
    return response;
  }

  seal(): void {
    this.sealed = true;
    this.responses.clear();
  }
}
