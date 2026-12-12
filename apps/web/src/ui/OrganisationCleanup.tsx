/** Disclosure stays unconditional: archived copy holders are absent from list_sinks. */
export function OrganisationCleanup({ alias = false }: { alias?: boolean }) {
  return (
    <p className="text-base text-muted">
      Existing CRM and warehouse copies{alias ? ' of the folded-in companies' : ''} will have their
      Datum key cleared and headcount set to 0, including copies at disabled and archived
      destinations. Connected event subscribers will be notified.
      {alias &&
        ' The canonical company’s records will be updated at subscribed, enabled destinations.'}
    </p>
  );
}
