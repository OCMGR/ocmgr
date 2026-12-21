import { SectionHeading } from './SectionHeading.js';

/** A settings page's own heading: `SectionHeading` at section size, with no count or action. */
export function SettingsHeading({ title, description }: { title: string; description: string }) {
  return <SectionHeading title={title} description={description} />;
}
