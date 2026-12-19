/** A site path ("/install/") under the base the site is served from ("/seshi/install/"). Starlight
 * adds the base to its own links, not to the links a component or a hero writes. */
export function withBase(link: string): string {
  if (!link.startsWith("/")) return link;
  return `${import.meta.env.BASE_URL.replace(/\/$/, "")}${link}`;
}
