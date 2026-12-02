// ?store= only prefills /display's store field.
export function displayPageUrl(origin: string, storeUrl: string): string {
  return `${origin.replace(/\/+$/, '')}/display?store=${encodeURIComponent(storeUrl)}`;
}
