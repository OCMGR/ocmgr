/**
 * Which connections read **per-registration** ids (ADR 0008 amendment).
 *
 * A Zoom registrant id, a Calendly invitee uuid and a Typeform response token
 * name one registration, so a regular is one identity per webinar, booking or
 * response. The reviewed catalogue mapping says so (`piece.per_registration_ids`),
 * and this reads that declaration for a connection as it is configured now,
 * which is what `Identity.perRegistrationIds` carries into the matcher.
 *
 * Only piece mappings carry the flag, and only a reviewed mapping in this
 * repository can: a connection names its mapping by `config.connector`
 * (`piece:zoom`), never by anything it supplies itself.
 */
import { type PieceMapping, pieceMappings } from '@ocmgr/pieces-host';

type Declaration = NonNullable<PieceMapping['piece']['per_registration_ids']>;

let declared: Map<string, Declaration> | undefined;

/** `piece:<id>` → the mapping's declaration, read once per process (the catalogue is static). */
function declarations(): Map<string, Declaration> {
  if (declared === undefined) {
    const out = new Map<string, Declaration>();
    for (const m of pieceMappings()) {
      const d = m.piece.per_registration_ids;
      if (d !== undefined) out.set(`piece:${m.id}`, d);
    }
    declared = out;
  }
  return declared;
}

/** The `piece:<id>` connector names whose mapping declares per-registration ids. */
export function perRegistrationConnectors(): string[] {
  return [...declarations().keys()].sort();
}

/**
 * Whether a connection, as configured now, reads per-registration ids. A
 * declaration with `unless_config` is off while any of those props holds a
 * non-empty value: Typeform keyed on a hidden member id or an email answer is
 * not keyed on a response.
 *
 * All-form Typeform names those fields per form, under `form_overrides`, and the
 * whole connection goes off with the first one. Nothing is lost by that: a form
 * with no override stores no address, so `registration_email` has nothing to
 * link there, and leaving it on would let two members who typed one address
 * merge automatically.
 */
export function connectionReadsPerRegistration(
  config: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  const connector = config?.connector;
  if (typeof connector !== 'string' || !connector.startsWith('piece:')) return false;
  const d = declarations().get(connector);
  if (d === undefined) return false;
  if (d === true) return true;
  return !d.unless_config.some((prop) => holdsValue(config?.[prop]));
}

/** `{}` and `{ FormAA: {} }` are saved but name nothing. */
function holdsValue(v: unknown): boolean {
  if (v === undefined || v === null || v === '') return false;
  return typeof v === 'object' ? Object.values(v).some(holdsValue) : true;
}
