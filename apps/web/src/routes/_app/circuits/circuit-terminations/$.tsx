import { createFileRoute, redirect } from '@tanstack/react-router';

export const Route = createFileRoute('/_app/circuits/circuit-terminations/$')({
  beforeLoad: () => {
    throw redirect({ to: '/circuits/circuit-terminations', replace: true });
  },
});
