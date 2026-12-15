// OperationDispatchInput is the pre-parse input: a defaulted field is optional for the sender and required after parsing.
import { describe, expectTypeOf, it } from 'vitest';

import type { ConsoleOperationName, OperationDispatchInput, OperationInput } from '../../index.js';

type RestoreWithoutTargetPath = Omit<OperationInput<'deploy.restoreHttpsLayer'>, 'target_path'>;

describe('OperationDispatchInput', () => {
  it('leaves a defaulted field optional while OperationInput requires it', () => {
    expectTypeOf<RestoreWithoutTargetPath>().toMatchTypeOf<OperationDispatchInput<'deploy.restoreHttpsLayer'>>();
    expectTypeOf<RestoreWithoutTargetPath>().not.toMatchTypeOf<OperationInput<'deploy.restoreHttpsLayer'>>();
  });

  it('equals OperationInput for the console operations, which have no defaults', () => {
    expectTypeOf<OperationDispatchInput<ConsoleOperationName>>().toEqualTypeOf<OperationInput<ConsoleOperationName>>();
  });
});
