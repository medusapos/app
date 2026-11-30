import { usePathname } from 'expo-router';
import { summarizeOutboxHealth } from '@tallyui/pos';
import { healthReadiness } from '../lib/health-readiness';
import { useOutboxContext } from '../lib/outbox-context';
import { usePluginSummary, usePluginSummaryRefresh } from '../lib/plugin-summary';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { useFrameHealthWarning } from './app-frame';

/**
 * Publishes the Health entry's amber dot to the frame: on while readiness is `warning`, in every area. A child of
 * AppFrame, so the frame itself needs neither the session nor the outboxes. Draws nothing.
 */
export function HealthRailBadge() {
  const { session } = useSession();
  const pathname = usePathname();
  const live = session && pathname !== '/login' ? session : null;
  const { state: sales } = useOutboxContext();
  const { registerOutbox } = useRegister();
  usePluginSummaryRefresh(live);
  const plugin = usePluginSummary(live);
  useFrameHealthWarning(live !== null && healthReadiness(plugin, summarizeOutboxHealth(sales, registerOutbox.state)).state === 'warning');
  return null;
}
