// The web prints through closure-print's hidden iframe and TallyUI's iframe transport; native-print.native.ts replaces this on a till.
export const nativePrintHtml: ((html: string) => Promise<void>) | undefined = undefined;
