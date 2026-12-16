import type { RegisterSessionCollection } from '@tallyui/pos';

export async function saleRegisterName(sessionId: string | undefined, sessions: RegisterSessionCollection | null | undefined,
  registers: readonly { id: string; name: string }[] | null): Promise<string | undefined> {
  if (!sessionId || !sessions || !registers) return undefined;
  try {
    const session = await sessions.findOne(sessionId).exec();
    return registers.find(register => register.id === session?.register_id)?.name;
  } catch {
    return undefined;
  }
}
