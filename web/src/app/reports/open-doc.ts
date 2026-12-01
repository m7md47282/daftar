import { Tabs } from '../shell/tabs';
import { docUrl, journalUrl } from '../core/urls';

// Drill-down from any report line to the original document.
export function openDoc(tabs: Tabs, _type: 'invoice' | 'voucher', kind: string, number: number) {
  tabs.go(kind === 'journal' ? journalUrl(number) : docUrl(kind, number));
}
