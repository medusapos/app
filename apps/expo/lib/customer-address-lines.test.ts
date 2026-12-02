import { describe, expect, it } from 'vitest';
import { customerAddressLines } from './customer-address-lines';

describe('customerAddressLines', () => {
  it('formats the full Spanish address in six lines', () => {
    expect(customerAddressLines({ firstName: ' Robert ', lastName: ' Abarca ', company: ' Cobalt Works ',
      address1: ' Calle Cervantes 40 ', address2: ' Unit 16 ', postcode: ' 50818 ', city: ' Barcelona ', state: ' B ', country: ' ES ' }))
      .toEqual(['Robert Abarca', 'Cobalt Works', 'Calle Cervantes 40', 'Unit 16', '50818 Barcelona B', 'ES']);
  });

  it.each([
    { country: 'US', city: 'Santa Fe', state: 'NM', postcode: '87595', line: 'Santa Fe, NM 87595' },
    { country: 'CA', city: 'Ottawa', state: 'ON', postcode: 'K1A 0B1', line: 'Ottawa, ON K1A 0B1' },
    { country: 'AU', city: 'Adelaide', state: 'SA', postcode: '5183', line: 'Adelaide SA 5183' },
    { country: 'DE', city: 'Hamburg', postcode: '43914', line: '43914 Hamburg' },
    { country: 'US', city: 'Santa Fe', line: 'Santa Fe' },
  ])('formats $line and omits missing address lines', ({ line, ...address }) => {
    expect(customerAddressLines(address)).toEqual([line, address.country]);
  });

  it('formats a padded lowercase US code as a US address', () => {
    expect(customerAddressLines({ country: ' us ', city: 'Santa Fe', state: 'NM', postcode: '87595' }))
      .toEqual(['Santa Fe, NM 87595', 'US']);
  });

  it('drops whitespace-only parts and lines', () => {
    expect(customerAddressLines({ firstName: ' ', lastName: 'Hopper', company: '\t', address1: 'One St',
      address2: ' ', city: ' Hamburg ', state: ' ', postcode: '43914', country: ' ' }))
      .toEqual(['Hopper', 'One St', '43914 Hamburg']);
  });

  it.each([undefined, null, {}])('returns no lines for an absent or empty address', (address) => {
    expect(customerAddressLines(address)).toEqual([]);
  });
});
