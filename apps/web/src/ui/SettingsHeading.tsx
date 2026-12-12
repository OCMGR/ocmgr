export function SettingsHeading({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex flex-col gap-1">
      <h2 className="text-section font-semibold">{title}</h2>
      <p className="text-base text-muted">{description}</p>
    </div>
  );
}
