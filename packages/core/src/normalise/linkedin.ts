/** Native refs carry just the slug. Common Room also accepts its public `in/slug` form. */
export function linkedinProfileSlug(value: string): string | undefined {
  const slug = value.replace(/^in\//i, '');
  return slug && slug !== '.' && slug !== '..' && !/[\s/\\?#:]/u.test(slug) ? slug : undefined;
}
