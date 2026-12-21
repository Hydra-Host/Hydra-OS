import { createFileRoute, redirect } from '@tanstack/react-router';

export const Route = createFileRoute('/_app/bgp/prefix-list-rules/$')({
  beforeLoad: () => {
    throw redirect({ to: '/bgp/prefix-list-rules', replace: true });
  },
});
