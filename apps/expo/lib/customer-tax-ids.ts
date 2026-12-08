// v2's picker list: customer-tax-ids/en/tablet-light-regular--cti-2-type-list.png.
export const MEDUSA_TAX_ID_TYPES: readonly { value: string; label: string }[] = [
  { value: 'eu_vat', label: 'EU VAT' },
  { value: 'gb_vat', label: 'UK VAT' },
  { value: 'au_abn', label: 'Australia ABN' },
  { value: 'br_cpf', label: 'Brazil CPF' },
  { value: 'br_cnpj', label: 'Brazil CNPJ' },
  { value: 'in_gst', label: 'India GSTIN' },
  { value: 'it_cf', label: 'Italy Codice Fiscale' },
  { value: 'it_piva', label: 'Italy Partita IVA' },
  { value: 'es_nif', label: 'Spain NIF' },
  { value: 'ar_cuit', label: 'Argentina CUIT' },
  { value: 'sa_vat', label: 'Saudi Arabia VAT' },
  { value: 'ca_gst_hst', label: 'Canada GST/HST' },
  { value: 'us_ein', label: 'US EIN' },
  { value: 'other', label: 'Other' },
];
