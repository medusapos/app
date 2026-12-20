import type { PrinterProfile } from '@tallyui/pos';

export function buildPrinterSetupReport(input: {
  app: { version: string; platform: string };
  printer: PrinterProfile;
  lastTest: { status: 'sent' | 'failed'; message: string } | null;
  now?: Date;
}): string {
  const { app, printer, lastTest, now = new Date() } = input;
  const { name, vendor, connectionType, port, columns, codePage, isDefault, autoOpenDrawer } = printer;
  return JSON.stringify({
    generatedAt: now.toISOString(),
    app: { version: app.version, platform: app.platform },
    printer: { name, vendor, connectionType, port, columns, codePage, isDefault, autoOpenDrawer, hasAddress: !!printer.address },
    lastTest: lastTest && { status: lastTest.status, message: lastTest.message },
  }, null, 2);
}
