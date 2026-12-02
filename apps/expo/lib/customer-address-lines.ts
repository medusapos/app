import type { CustomerAddress } from '@tallyui/core';

export function customerAddressLines(address: CustomerAddress | null | undefined): string[] {
  if (!address) return [];
  const country = address.country?.trim().toUpperCase();
  const city = address.city?.trim();
  const state = address.state?.trim();
  const postcode = address.postcode?.trim();
  const name = [address.firstName?.trim(), address.lastName?.trim()].filter(Boolean).join(' ');
  let cityLine: string;
  if (country === 'US' || country === 'CA') {
    const region = [state, postcode].filter(Boolean).join(' ');
    cityLine = [city, region].filter(Boolean).join(', ');
  } else {
    cityLine = (country === 'AU' ? [city, state, postcode] : [postcode, city, state]).filter(Boolean).join(' ');
  }
  return [name, address.company?.trim(), address.address1?.trim(), address.address2?.trim(), cityLine, country]
    .filter((line): line is string => !!line);
}
