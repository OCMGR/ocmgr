/** Shared HubSpot property names and validation for setup and ingestion. */
import { z } from 'zod';

const PropertyName = z.string().regex(/^[a-z][a-z0-9_]{0,127}$/);
export const CONTACT_PROPERTIES = {
  email: 'email',
  firstName: 'firstname',
  lastName: 'lastname',
  company: 'company',
  title: 'jobtitle',
  city: 'city',
  state: 'state',
  country: 'country',
  linkedin: 'hs_linkedin_url',
  role: 'hs_role',
  seniority: 'hs_seniority',
  subRole: 'hs_sub_role',
};
export const COMPANY_PROPERTIES = {
  name: 'name',
  domain: 'domain',
  industry: 'industry',
  employees: 'numberofemployees',
  city: 'city',
  state: 'state',
  country: 'country',
  linkedin: 'linkedin_company_page',
  website: 'website',
};
const mapSchema = (names: Record<string, string>) =>
  z.strictObject(
    Object.fromEntries(Object.entries(names).map(([k, v]) => [k, PropertyName.default(v)])),
  );
export const HubSpotPropertyMap = z.strictObject({
  contact: mapSchema(CONTACT_PROPERTIES).prefault({}),
  company: mapSchema(COMPANY_PROPERTIES).prefault({}),
});
