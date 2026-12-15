import { initTsrReactQuery } from '@ts-rest/react-query/v5';

import { contractFragment } from '../contract';

export const tsr = initTsrReactQuery(contractFragment, {
  baseUrl: '',
  baseHeaders: {},
  credentials: 'include',
});
