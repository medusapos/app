import { asSoldSplit } from '../as-sold'

describe('asSoldSplit grossMajor (#1407)', () => {
  const item = { id: 'item_a', quantity: 3, raw_total: { value: '3.5343' }, raw_tax_total: { value: '0.5643' } }

  it('A1: keeps the unrounded gross for three units at 0.99 excluding 19% tax', () => {
    const sold = asSoldSplit({ ...item, raw_unit_price: { value: '0.99' }, is_tax_inclusive: false,
      tax_lines: [{ rate: 19 }], adjustments: [] }, 2)
    expect(sold).toMatchObject({ netMinor: 297, taxMinor: 56 })
    expect(sold.grossMajor).toMatch(/^\d+(\.\d+)?$/)
    expect(Number(sold.grossMajor)).toBe(3.5343)
  })

  it('A2: keeps the same gross from the live total without a unit price', () => {
    const sold = asSoldSplit(item, 2)
    expect(sold).toMatchObject({ netMinor: 297, taxMinor: 56 })
    expect(sold.grossMajor).toMatch(/^\d+(\.\d+)?$/)
    expect(Number(sold.grossMajor)).toBe(3.5343)
  })

  it('A3: omits a negative gross', () => {
    const sold = asSoldSplit({ ...item, raw_total: { value: '-1.00' }, raw_tax_total: { value: '0' } }, 2)
    expect(sold).not.toHaveProperty('grossMajor')
  })

  it('A4: expands an exponent to a plain decimal', () => {
    const sold = asSoldSplit({ ...item, quantity: 1, raw_total: { value: '1e-7' }, raw_tax_total: { value: '0' } }, 2)
    expect(sold.grossMajor).toMatch(/^\d+(\.\d+)?$/)
    expect(Number(sold.grossMajor)).toBe(1e-7)
  })

  it('A5: keeps the gross for three units at 99 excluding 10% tax with zero currency decimals', () => {
    const sold = asSoldSplit({ ...item, raw_total: { value: '326.7' }, raw_tax_total: { value: '29.7' } }, 0)
    expect(sold).toMatchObject({ netMinor: 297, taxMinor: 30 })
    expect(sold.grossMajor).toMatch(/^\d+(\.\d+)?$/)
    expect(Number(sold.grossMajor)).toBe(326.7)
  })
})
