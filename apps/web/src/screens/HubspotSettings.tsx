import {
  COMPANY_PROPERTIES,
  CONTACT_PROPERTIES,
  HubSpotPropertyMap,
} from '@ocmgr/connector-catalogue/browser';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { docsUrl } from '../lib/docs.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';
import { AuthoriseForSinks } from './AuthoriseForSinks.js';

const defaults = { contact: CONTACT_PROPERTIES, company: COMPANY_PROPERTIES };
type Choices = Record<'contact' | 'company', Record<string, string>>;
function savedChoices(config: Record<string, unknown>): Choices {
  const parsed = HubSpotPropertyMap.safeParse(config.hubspotProperties ?? {});
  const values = parsed.success ? parsed.data : HubSpotPropertyMap.parse({});
  return Object.fromEntries(
    Object.entries(defaults).map(([kind, fields]) => [
      kind,
      Object.fromEntries(
        Object.entries(fields).map(([key, value]) => [
          key,
          values[kind as keyof Choices][key] === value
            ? ''
            : (values[kind as keyof Choices][key] ?? ''),
        ]),
      ),
    ]),
  ) as Choices;
}

/**
 * Whether an explicit HubSpot clear stops that value showing. Saved on its own,
 * away from the mappings form, because turning it on can dissolve derived
 * organisations and so write to any Company sink that has received them.
 */
function CrmClearsSetting({
  connectionId,
  config,
}: {
  connectionId: string;
  config: Record<string, unknown>;
}) {
  const cache = useQueryClient();
  const [saved, setSaved] = useState(config.crmClears === 'retract');
  const [retract, setRetract] = useState(saved);
  const save = useMutation({
    mutationFn: async () => {
      await unwrap(
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id: connectionId } },
          body: { config: { crmClears: retract ? 'retract' : 'retain' } },
        }),
      );
      setSaved(retract);
      void cache.invalidateQueries({ queryKey: ['connection', connectionId] });
    },
  });
  return (
    <section aria-label="HubSpot explicit clears" className="flex flex-col gap-3">
      <h3 className="text-title font-semibold text-ink">Explicit clears</h3>
      <p className="text-base text-muted">
        Off, a field blanked in HubSpot keeps its earlier value in the member’s profile. On, HubSpot
        stops contributing that value to profiles and derived organisations. History, identity links
        and other sources’ values stay. On applies at the next read; off catches up in the
        background.
      </p>
      <label className="flex items-center gap-2 text-base text-ink">
        <input
          type="checkbox"
          checked={retract}
          disabled={save.isPending}
          onChange={(event) => {
            save.reset();
            setRetract(event.target.checked);
          }}
        />
        Stop showing values cleared in HubSpot
      </label>
      {retract && !saved && (
        <p role="note" className="text-base text-muted">
          An organisation left with no members is dissolved, and any Company sink that received it
          has its community key and headcount cleared, even if that sink is now off.
        </p>
      )}
      <Control
        type="button"
        disabled={save.isPending || retract === saved}
        onClick={() => save.mutate()}
      >
        {save.isPending ? 'Saving…' : 'Save clear handling'}
      </Control>
      {save.error && <p role="alert">{save.error.message}</p>}
      {save.isSuccess && <p role="status">Clear handling saved.</p>}
    </section>
  );
}

/** Import mappings only: changing these never changes destination fields or credentials. */
export function HubspotSettings({
  connectionId,
  config,
}: {
  connectionId: string;
  config: Record<string, unknown>;
}) {
  const cache = useQueryClient();
  const [saved, setSaved] = useState(() => savedChoices(config));
  const [choices, setChoices] = useState(saved);
  const [stored, setStored] = useState(false);
  const dirty = JSON.stringify(saved) !== JSON.stringify(choices);
  const save = useMutation({
    mutationFn: async () => {
      setStored(false);
      const effective = Object.fromEntries(
        Object.entries(defaults).map(([kind, fields]) => [
          kind,
          Object.fromEntries(
            Object.entries(fields).map(([key, fallback]) => [
              key,
              choices[kind as keyof Choices][key]?.trim() || fallback,
            ]),
          ),
        ]),
      );
      if (!HubSpotPropertyMap.safeParse(effective).success)
        throw new Error(
          'Use HubSpot internal property names: lowercase letters, digits and underscores, starting with a letter.',
        );
      // Send concrete defaults: the stored map then says what was effective,
      // rather than depending on the defaults of the release that reads it.
      await unwrap(
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id: connectionId } },
          body: { config: { hubspotProperties: effective } },
        }),
      );
      const normalized = Object.fromEntries(
        Object.entries(choices).map(([kind, fields]) => [
          kind,
          Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value.trim()])),
        ]),
      ) as Choices;
      setChoices(normalized);
      setSaved(normalized);
      setStored(true);
      void cache.invalidateQueries({ queryKey: ['connection', connectionId] });
      return unwrap(
        await api.POST('/v1/connections/{id}/verify', {
          params: { path: { id: connectionId } },
          body: {},
        }),
      );
    },
    onSettled: () => {
      void cache.invalidateQueries({ queryKey: ['connections'] });
    },
  });
  return (
    <>
      <section aria-label="HubSpot enrichment mappings" className="flex flex-col gap-3">
        <h3 className="text-title font-semibold text-ink">Enrichment properties</h3>
        <p className="text-base text-muted">
          Use custom HubSpot properties for imported facts. Leave a field blank to use its default.
        </p>
        <SettingsLeaveGuard dirty={dirty} pending={save.isPending} />
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!save.isPending) save.mutate();
          }}
        >
          {(Object.keys(defaults) as (keyof Choices)[]).map((kind) => (
            <details key={kind} className="text-base">
              <summary className="cursor-pointer text-accent-text">
                {kind === 'contact' ? 'Contact properties' : 'Company properties'}
              </summary>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                {Object.entries(defaults[kind]).map(([key, fallback]) => (
                  <label key={key} className="flex flex-col gap-1.5">
                    {`${kind === 'contact' ? 'Contact' : 'Company'} ${key.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`)}`}
                    <input
                      value={choices[kind][key] ?? ''}
                      placeholder={fallback}
                      disabled={save.isPending}
                      maxLength={128}
                      onChange={(event) => {
                        // What the last save said was about the values before this edit.
                        save.reset();
                        setChoices((previous) => ({
                          ...previous,
                          [kind]: { ...previous[kind], [key]: event.target.value },
                        }));
                      }}
                      className="rounded-control border border-rule bg-ground px-3 py-2 font-mono"
                    />
                  </label>
                ))}
              </div>
            </details>
          ))}
          <a
            className="text-base text-accent-text hover:underline"
            href={docsUrl('sources/hubspot')}
            target="_blank"
            rel="noreferrer"
          >
            Property mapping guide ↗
          </a>
          <Control type="submit" disabled={save.isPending}>
            {save.isPending ? 'Saving…' : 'Save and verify'}
          </Control>
          {save.error && (
            <p role="alert">
              {stored ? 'Mappings saved. Verification failed: ' : ''}
              {save.error.message}
            </p>
          )}
          {save.data && (
            <p role="status">
              {save.data.ok
                ? 'Mappings saved and access verified. Run now to refresh imported facts.'
                : `Mappings saved. Verification failed: ${save.data.message}`}
            </p>
          )}
        </form>
      </section>
      <CrmClearsSetting connectionId={connectionId} config={config} />
      <section aria-label="Writing to HubSpot" className="flex flex-col gap-3">
        <h3 className="text-title font-semibold text-ink">Writing to HubSpot</h3>
        <p className="text-base text-muted">
          This connection reads from HubSpot. A sink that writes contacts or companies back needs
          write access too. Authorise for sinks to reconnect with it: HubSpot asks you to approve,
          then returns you to Sources.
        </p>
        <AuthoriseForSinks connectionId={connectionId} className="w-max" />
      </section>
    </>
  );
}
