// Buyer billing for a fabric sales document. Reading this does not change the customer or the ledger.
// The simplified path here is the ordinary consumer invoice. A business is not switched to it to skip gaps.

export type Gap = { path: string; name: string };

export type BillInput = {
  invoiceType?: string;
  exportInvoice?: boolean;
};

import { buyerIdNumber, buyerIdProblem, buyerScheme } from '../core/id-schemes.ts';

const VAT = /^3\d{13}3$/;
const POSTAL = /^\d{5}$/;
const text = (value: unknown) => String(value ?? '').trim();

export function billingGaps(profile: Record<string, unknown> | null | undefined, doc: BillInput): Gap[] {
  const p = profile ?? {};
  const type = doc.invoiceType ?? 'standard';
  const entity = text(p.entityType);
  const dealing = text(p.dealing);
  const country = text(p.country).toUpperCase();
  const vatStatus = text(p.vatStatus);
  const gaps: Gap[] = [];
  const need = (ok: boolean, path: string, name: string) => { if (!ok) gaps.push({ path, name }); };

  if (type === 'simplified') {
    if (entity && entity !== 'individual') gaps.push({ path: 'invoiceType', name: 'لا تُحوَّل المنشأة إلى فاتورة مبسطة لإسقاط نواقص العادية' });
    if (dealing && dealing !== 'consumer') gaps.push({ path: 'dealing', name: 'المبسطة في هذا المسار لمستهلك فرد' });
    need(entity === 'individual', 'entityType', 'نوع الكيان');
    need(dealing === 'consumer', 'dealing', 'صفة التعامل');
    return gaps;
  }

  need(!!text(p.legalName), 'legalName', 'الاسم القانوني');
  need(!!country, 'country', 'دولة العنوان');
  if (country === 'SA') {
    need(!!text(p.city), 'city', 'المدينة');
    need(!!text(p.district), 'district', 'الحي');
    need(!!text(p.street), 'street', 'الشارع');
    need(!!text(p.buildingNumber), 'buildingNumber', 'رقم المبنى');
    need(POSTAL.test(text(p.postalCode)), 'postalCode', 'الرمز البريدي');
  } else if (country) {
    need(!!text(p.city), 'city', 'المدينة');
    need(!!text(p.street), 'street', 'الشارع');
  }

  if (doc.exportInvoice) return gaps;

  if (vatStatus === 'registered' || text(p.taxNumber)) {
    need(VAT.test(text(p.taxNumber)), 'taxNumber', 'الرقم الضريبي');
  } else if (country === 'SA' && vatStatus === 'unregistered') {
    need(!!buyerScheme(p.identifierType), 'identifierType', 'نوع المعرّف البديل (هوية، إقامة، سجل تجاري…)');
    const problem = buyerScheme(p.identifierType) ? buyerIdProblem(p.identifierType, p.identifierNumber) : null;
    need(!problem, 'identifierNumber', `رقم المعرّف البديل (${problem ?? ''})`);
  } else if (country === 'SA') {
    need(false, 'vatStatus', 'حالة التسجيل');
  }
  return gaps;
}

export function billingSnapshot(profile: Record<string, unknown> | null | undefined, doc: BillInput) {
  const p = profile ?? {};
  const gaps = billingGaps(p, doc);
  const taxNumber = text(p.taxNumber);
  return {
    ready: gaps.length === 0,
    gaps,
    snapshot: {
      profileVersion: Number(p.profileVersion ?? 0),
      legalName: text(p.legalName),
      entityType: text(p.entityType),
      dealing: text(p.dealing),
      country: text(p.country).toUpperCase(),
      vatStatus: text(p.vatStatus),
      invoiceType: doc.invoiceType ?? 'standard',
      exportInvoice: !!doc.exportInvoice,
      taxField: doc.exportInvoice ? null : (taxNumber || null),
      identifierType: buyerScheme(p.identifierType) ?? text(p.identifierType),
      identifierNumber: buyerIdNumber(p.identifierNumber) ?? text(p.identifierNumber),
      city: text(p.city),
      district: text(p.district),
      street: text(p.street),
      buildingNumber: text(p.buildingNumber),
      postalCode: text(p.postalCode),
    },
  };
}
