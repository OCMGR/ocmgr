import { Link } from '@tanstack/react-router';

/** Linked from History and Recent auto-merges, which both list member ids. */
export function MemberLink({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <Link to="/members/$id" params={{ id }} className="text-accent-text hover:underline">
      {children}
    </Link>
  );
}
