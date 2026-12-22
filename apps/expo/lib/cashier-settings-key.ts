export function cashierSettingsKey(tillKey: string, email: string): string {
  const cashier = email.trim().toLowerCase();
  return cashier ? `${tillKey}|${cashier}` : tillKey;
}
