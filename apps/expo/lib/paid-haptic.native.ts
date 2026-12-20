import * as Haptics from 'expo-haptics';

export function vibratePaid(): void {
  try {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  } catch { /* Feedback failures must never interrupt a sale. */ }
}
