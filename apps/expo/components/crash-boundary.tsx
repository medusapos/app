import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { AppText } from './app-text';
import { GateScreen } from './gate-screen';
import { screenLogger } from '../lib/logging';

const REASON_LIMIT = 300;
const STACK_LIMIT = 1000;

// Anything can be thrown: a string is its own message, and a value without one has no reason to show.
function reasonOf(error: unknown): string {
  const message = typeof error === 'string' ? error : (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' ? message.trim().slice(0, REASON_LIMIT) : '';
}

type Props = {
  children: ReactNode;
  /** Whether the card shows the error's message; false on the customer display, which faces the customer. */
  reason?: boolean;
  /** Lays the card over the whole window, for a portal host: it is a sibling of the app and has no room of its own. */
  cover?: boolean;
};

/** Shows a card in place of children that throw while they draw, so the rest of the till stays up (WCPOS v2's "Something went wrong"). */
export class CrashBoundary extends Component<Props, { caught: { error: unknown } | null }> {
  // Wrapped, because the thrown value itself can be null or undefined.
  state: { caught: { error: unknown } | null } = { caught: null };

  static getDerivedStateFromError(error: unknown) {
    return { caught: { error } };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    try {
      const reason = reasonOf(error);
      screenLogger.error(`Part of the screen could not be shown${reason && `: ${reason}`}`,
        { error: error instanceof Error ? error.name : typeof error, componentStack: (info.componentStack ?? '').trim().slice(0, STACK_LIMIT) });
    } catch {
      // A failing log must not take the card down.
    }
  }

  render() {
    const { caught } = this.state;
    if (!caught) return this.props.children;
    const reason = this.props.reason === false ? '' : reasonOf(caught.error);
    const card = <GateScreen testID="crash" tone="bad" title="Something went wrong"
      description="Try again opens it again. Sales and payments already saved on this device are kept."
      primary={{ label: 'Try again', onPress: () => this.setState({ caught: null }) }}
      secondary={Platform.OS === 'web' ? { label: 'Reload', onPress: () => window.location.reload() } : undefined}>
      {reason !== '' && <AppText testID="crash-reason" className="text-center text-sm text-muted-foreground">{reason}</AppText>}
    </GateScreen>;
    // Level with the dialogs' z-50, below the setting-not-saved toast.
    return this.props.cover ? <View testID="crash-cover" style={[StyleSheet.absoluteFill, { zIndex: 50 }]}>{card}</View> : card;
  }
}
