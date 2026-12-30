import { useOverlayStep } from '../lib/use-address-step';

// While mounted, the browser's Back calls `onBack` instead of closing the record below; false keeps the step.
export function OverlayBackStep({ onBack }: { onBack: () => boolean }) {
  useOverlayStep(onBack);
  return null;
}
