import { createApiClient, type ApiClient } from '@repo/api-client';

export const operatorApi: ApiClient = createApiClient({ baseUrl: '', credentials: 'include' });
