import { View } from 'react-native';
import { Skeleton } from '@tallyui/components';

// WCPOS v2's DataTableSkeleton shows still lines while the first page loads.
export function ListSkeleton({ label, testID, rows = 5, columns = 3 }: {
  label: string; testID?: string; rows?: number; columns?: number;
}) {
  return (
    <View testID={testID} accessibilityRole="progressbar" accessibilityLabel={label} aria-busy className="w-full">
      {Array.from({ length: rows }, (_, row) => (
        <View key={row} className="flex-row gap-3 px-4 py-3">
          {Array.from({ length: columns }, (_, column) => (
            <Skeleton key={column} testID="list-skeleton-line" shape="line" className="flex-1" />
          ))}
        </View>
      ))}
    </View>
  );
}
