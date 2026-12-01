// Feature switches; keep in step with server/src/core/features.ts.
//
// control: the "transfer of control" (السيطرة) choices — a shipment's «before control» ownership, the sales order's control
// terms and the delivery's control basis. Off since 2026-11-16: the fields are hidden and the defaults used; the code stays.
//
// shipmentReceiveTabs: the shipment page's «الاستلام والمطابقة» and «الفروقات والمطالبات» tabs in its tab bar. Off since
// 2026-11-16 for a simpler page; receiving still opens from «استلام الشحنات واللفات» and the invoice's «الاستلام» link
// (?tab=receipts / ?tab=variances), which show the same screens.
export const FEATURES = { control: false, shipmentReceiveTabs: false } as const;
