// Feature switches. Off keeps the code and the stored data; the rules and screens behind it simply stand aside.
//
// control: the "transfer of control" (السيطرة) rules — a purchasing shipment «before control» blocking invoices, receipts
// and cost allocation; sales control terms and delivery control basis. Off since 2026-11-16 to keep the flows simple:
// new shipments open as «in transit», existing «before control» shipments are no longer blocked. Turn back on here
// and in web/src/app/core/features.ts together.
// Tests that cover a switched-off rule turn it on for their file (FEATURES.control = true).
// receivedCheck: closing a shipment requires every invoiced quantity received or its shortage settled. Off since
// 2026-11-16: an invoice is taken to mean the goods arrived, so the quantity is not checked (the cost still has to leave
// the shipment account before it closes).
// autoReceive: approving a shipment's distribution from the screens also receives every quantity still open into the
// branch's first warehouse at the approved cost, so the shipment account clears at once (on 2026-11-16: an invoice means
// the goods arrived). Off, receiving is the separate step it was.
export const FEATURES: { control: boolean; receivedCheck: boolean; autoReceive: boolean } = { control: false, receivedCheck: false, autoReceive: true };

/** a shipment that the control rule holds back (never, while the rule is off) */
export const heldBeforeControl = (s: { ownership?: string } | null | undefined) => FEATURES.control && s?.ownership === 'before_control';
