// E-invoicing with the Zakat, Tax and Customs Authority, in the system's own terms. The system talks to the
// authority's Fatoora gateway directly — no middleman: it holds each company's device key and certificates, builds
// and signs the UBL itself and keeps the device's invoice chain. Amounts are plain decimal text, never floats.

export type DocKind = 'invoice' | 'credit_note' | 'debit_note';
// standard: business to business (cleared by the authority before it reaches the buyer); simplified: to consumers (reported)
export type InvoiceType = 'standard' | 'simplified';
export type TaxCategory = 'S' | 'Z' | 'E' | 'O';
export type Environment = 'sandbox' | 'simulation' | 'production';

export type Address = {
  street: string | null; additional_street?: string | null; building: string | null; plot?: string | null;
  district: string | null; city: string | null; postal_code: string | null; region?: string | null; country: string; // ISO 3166-1 alpha-2
};

// The seller as the authority registers it (the company and its issuing unit).
export type Seller = {
  vat_number: string;
  name: string;            // organization name
  unit_name: string;       // the branch or device that issues (organization unit)
  common_name: string;     // a name for this issuing unit
  serial: string;          // 1-<solution>|2-<version>|3-<serial>
  industry: string;
  id_scheme: string;       // CRN, MOM, MLS, 700, SAG, OTH
  id_number: string | null;
  address: Address;
  types: 'standard' | 'simplified' | 'both';
};

export type Buyer = {
  name: string | null; vat_number: string | null; id_scheme: string | null; id_number: string | null; address: Address | null;
};

export type Line = {
  name: string;
  quantity: string;
  price: string;           // per unit, before tax and discount
  discount: string;        // the line's whole discount (its own and its share of the document's)
  net?: string | null;     // the line amount after discounts, before VAT, as booked (wins over price × quantity)
  vat?: string | null;     // the line VAT as booked
  category: TaxCategory;
  rate: string;            // percent
  exemption_code?: string | null;  // VATEX-SA-… for Z, E and O
  exemption_text?: string | null;
};

export type Document = {
  kind: DocKind;
  type: InvoiceType;
  number: string;          // the system's own document number
  issued_at: string;       // ISO date-time
  supply_date: string | null;
  currency: string;
  rate: string | null;     // to SAR, for another currency
  buyer: Buyer | null;
  lines: Line[];
  // a credit or debit note names the invoice it corrects and why
  reference: { number: string; reason: string } | null;
  payment: 'cash' | 'credit' | 'bank' | 'card' | null;
  notes: string | null;
  // the tax-inclusive total the system booked; a document whose UBL totals differ is never signed
  expected_total: string;
};

// The device's place in its chain when a document is signed: the document's UUID, its counter and the previous hash.
export type Chain = { uuid: string; icv: number; previous_hash: string };
export type Signed = { xml: string; hash: string; qr: string };

export type Outcome = {
  status: 'cleared' | 'reported' | 'rejected' | 'unknown';
  qr: string | null;           // the QR to print (the authority's own on a cleared invoice)
  xml: string | null;          // the cleared XML as the authority stamped it, when it returns one
  warnings: string[];
  errors: string[];
};

// What onboarding leaves: the device's credentials (kept as they are, opaque to the system) and a few facts to show.
export type Connected = { credentials: Record<string, unknown>; summary: Record<string, unknown> };

export interface Provider {
  key: string;
  label: string;
  connect(seller: Seller, otp: string, env: Environment): Promise<Connected>;
  // local and synchronous: builds and signs; refuses a document that cannot be valid
  sign(credentials: Record<string, unknown>, seller: Seller, doc: Document, chain: Chain): Signed;
  send(credentials: Record<string, unknown>, doc: Document, signed: Signed & { uuid: string }): Promise<Outcome>;
}
