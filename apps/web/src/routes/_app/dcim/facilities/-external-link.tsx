import { SafeExternalLink } from '@repo/ui/components/safe-external-link';

export function ExternalLink({ href }: { href: string }) {
  return (
    <SafeExternalLink href={href} className="hover:text-primary truncate underline">
      {href}
    </SafeExternalLink>
  );
}
