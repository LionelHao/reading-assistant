/** TypeScript boundary for the host's public-page reader. */
export function publicWebUrl(value: string): URL;
export class SyntheticWebAddressError extends Error {}
export class UnverifiedProxyAddressError extends Error {}
export interface PublicPage {
  finalUrl: string;
  title: string;
  text: string;
  publishedAt?: string;
}
export function readPublicSearchPage(
  value: string,
  signal: AbortSignal,
  options?: { proxyCompatibility?: boolean },
): Promise<PublicPage>;
