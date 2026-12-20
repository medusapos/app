import { useEffect } from 'react';
import { vibratePaid } from './paid-haptic';

export function usePaidHaptic(paidSaleId: string | undefined): void {
  useEffect(() => {
    if (paidSaleId !== undefined) vibratePaid();
  }, [paidSaleId]);
}
