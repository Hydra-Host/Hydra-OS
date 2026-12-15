import { Eye, EyeOff } from 'lucide-react';

function PasswordRevealToggle({ revealed, onToggle }: { revealed: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className="text-text-muted hover:text-text-primary absolute top-1/2 right-3 -translate-y-1/2"
      aria-label={revealed ? 'Hide password' : 'Show password'}
      aria-pressed={revealed}
    >
      {revealed ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
    </button>
  );
}

export { PasswordRevealToggle };
