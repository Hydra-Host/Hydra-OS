import { Alert, AlertDescription, AlertTitle } from '@repo/ui/components/alert';
import { unwrapErrorMessage } from '@repo/utils';
import { isForbiddenError } from '../hooks/api-errors';

export function QueryError({ error, resource }: { error: unknown; resource: string }) {
  if (isForbiddenError(error)) {
    return (
      <Alert variant="destructive">
        <AlertTitle>Permission denied</AlertTitle>
        <AlertDescription>
          You don&apos;t have permission to view {resource}. Ask an administrator to assign you a role that grants
          access.
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <Alert variant="destructive">
      <AlertTitle>Failed to load {resource}</AlertTitle>
      <AlertDescription>{unwrapErrorMessage(error, `An unknown error occurred loading ${resource}.`)}</AlertDescription>
    </Alert>
  );
}
