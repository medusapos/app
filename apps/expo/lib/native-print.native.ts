import { printAsync } from 'expo-print';

// A native till prints HTML through the OS print dialog, as v2's system-print-adapter.ts does with expo-print. Passed to
// TallyUI's createSystemPrintTransport as SystemPrintTransportOptions.printHtml, and used by closure-print's printHtml.
export const nativePrintHtml: ((html: string) => Promise<void>) | undefined = (html) => printAsync({ html }).then(() => undefined);
