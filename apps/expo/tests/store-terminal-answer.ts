/** Stores the answer "this store has no card reader", read now, so an unanswered `/info` marks no manual card payment. */
export function rememberNoReader(baseUrl: string) {
  localStorage.setItem(`medusapos.store-terminal.${baseUrl}`, JSON.stringify({ contract: 22, terminal: null, readAt: Date.now() }));
}
