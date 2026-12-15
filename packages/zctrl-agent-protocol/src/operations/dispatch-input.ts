import type { z } from 'zod';

import type { OperationName, operations } from './index.js';

// What a dispatcher sends: defaulted fields stay optional until the agent parses the input.
export type OperationDispatchInput<N extends OperationName> = z.input<(typeof operations)[N]['input']>;
