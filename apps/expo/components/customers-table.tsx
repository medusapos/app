import { useState, type ReactNode } from 'react';
import { Platform, Pressable, View, useWindowDimensions, type ViewStyle } from 'react-native';
import {
  Avatar, avatarInitials, ChevronDownIcon, ChevronRightIcon, ChevronUpIcon, IconButton, ListRow, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Text as TableText, usePointer,
} from '@tallyui/components';
import type { Customer } from '@tallyui/core';
import { sortProducts, type ProductSort } from '@tallyui/pos';
import { customerAddressLines } from '../lib/customer-address-lines';
import { DEFAULT_CUSTOMER_COLUMNS, DEFAULT_CUSTOMER_COLUMN_ORDER, type CustomerColumn, type CustomerColumnSettings } from '../lib/customer-columns';
import { formatShortDay } from '../lib/format-date';
import { AppText as Text } from './app-text';
import { useTableColumnWidths } from './table-column-widths';

// v2 shows rows below 768 px, like the Sale: the table's columns are too narrow to read.
export const PHONE_BREAKPOINT = 768;

const sortFields = ['id', 'firstName', 'lastName', 'email', 'createdAt'] as const;
type SortField = typeof sortFields[number];
export const isCustomerSortField = (field: string): field is SortField => sortFields.some((id) => id === field);
// v2's opening order for the customers table.
export const DEFAULT_CUSTOMER_SORT: ProductSort = { field: 'lastName', dir: 'asc' };

// The columns that share the free width, and so can be resized; Avatar and Actions are fixed.
const SHARES = { id: 1, firstName: 1, lastName: 1, email: 2, billing: 2, shipping: 2, createdAt: 1 };
// Below 1024 px, as in the coupons table, the names and the date take room from the email and the addresses.
const WIDE_TABLE_MIN_WIDTH = 1024;
const COMPACT_SHARES = { id: 1, firstName: 1.5, lastName: 1.5, email: 1.5, billing: 1.4, shipping: 1.4, createdAt: 1.6 };

// v2's customers table, with a multi-line billing address. Below PHONE_BREAKPOINT it is v2's phone list instead: one row
// per customer, avatar, name over email, billing city and country at the right, as in v2's customers/row.tsx.
export function CustomersTable({ customers, onOpen, columns = DEFAULT_CUSTOMER_COLUMNS, order = DEFAULT_CUSTOMER_COLUMN_ORDER, emptyState,
  sort: controlledSort = DEFAULT_CUSTOMER_SORT, onSortChange }: {
  sort?: ProductSort | null; onSortChange?: (sort: ProductSort | null) => void;
  emptyState?: ReactNode;
  customers: Customer[]; onOpen?: (customer: Customer) => void; columns?: CustomerColumnSettings; order?: CustomerColumn[];
}) {
  const [localSort, setLocalSort] = useState<ProductSort | null>(DEFAULT_CUSTOMER_SORT);
  const sort = onSortChange ? controlledSort : localSort;
  const setSort = onSortChange ?? setLocalSort;
  const { width } = useWindowDimensions();
  const phone = width < PHONE_BREAKPOINT;
  const visible = order.filter((id) => columns[id]);
  const widths = useTableColumnWidths<CustomerColumn>('customers', visible, width < WIDE_TABLE_MIN_WIDTH ? COMPACT_SHARES : SHARES);
  const chevronOpens = usePointer() === 'fine' && visible.includes('actions');
  if (customers.length === 0 && (phone || emptyState == null)) return emptyState ?? null;
  const activeSort = sort; // v2's DataTable only hides the column, so its sort stays active.
  const rows = sortProducts(customers, activeSort, (customer, field) => customer[field as SortField]);
  const rowProps = (customer: Customer) => ({ testID: `customer-row-${customer.id}`,
    accessibilityLabel: [customer.name, customer.email, customer.phone].filter(Boolean).join(', ') });
  // A phone has no sort headers, so its rows keep the opening order.
  if (phone) return <View testID="customers-phone-list">{rows.map((customer) => {
    const title = customer.name || (columns.email ? customer.email : '') || customer.phone || '';
    const place = [customer.billing?.city?.trim(), customer.billing?.country?.trim().toUpperCase()].filter(Boolean).join(', ');
    const line = `customer-line-${customer.id}`;
    const leading = columns.avatar ? <Avatar fallback={avatarInitials(customer.name)} tone="primary" size="md" /> : null;
    const body = (
      <>
        <Text testID={`${line}-name`} numberOfLines={1} className="text-foreground">{title}</Text>
        {columns.email && customer.email && customer.email !== title
          ? <Text testID={`${line}-email`} numberOfLines={1} className="text-sm text-muted-foreground">{customer.email}</Text> : null}
      </>
    );
    const trailing = <>
      {columns.billing && place ? <Text testID={`${line}-place`} numberOfLines={1} className="max-w-1/3 text-sm text-muted-foreground">{place}</Text> : null}
      {onOpen ? <Text className="text-muted-foreground">›</Text> : null}
    </>;
    const className = 'flex-row items-center gap-3 border-b border-border px-4 py-3';
    return onOpen
      ? <ListRow key={customer.id} {...rowProps(customer)} className="px-4 py-3" accessibilityRole="button"
          leading={leading} trailing={trailing} onPress={() => onOpen(customer)}>{body}</ListRow>
      : <View key={customer.id} {...rowProps(customer)} className={className}>{leading}<View className="min-w-0 flex-1">{body}</View>{trailing}</View>;
  })}</View>;
  const sticky = Platform.OS === 'web';
  const sortHead = (field: SortField, label: string) => {
    const dir = activeSort?.field === field ? activeSort.dir : null;
    return <TableHead key={field} {...widths.head(field, label)} aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}>
      <Pressable accessibilityRole="button" accessibilityLabel={`Sort by ${label}`} testID={`customers-sort-${field}`}
        className="min-w-0 shrink flex-row items-center"
        onPress={() => setSort(sort?.field === field ? { field, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { field, dir: 'asc' })}>
        <TableText numberOfLines={1} className="min-w-0 shrink">{label}</TableText>
        {dir ? <View testID={`customers-sort-${field}-${dir}`} className="ml-1 shrink-0">
          {dir === 'asc'
            ? <ChevronUpIcon size={14} className="text-muted-foreground" />
            : <ChevronDownIcon size={14} className="text-muted-foreground" />}
        </View> : null}
      </Pressable>
      {widths.handle(field, label)}
    </TableHead>;
  };
  return (
    <Table testID="customers-table" className={`w-full ${widths.tableClass}`}>
      <TableHeader style={sticky ? { display: 'contents' } : undefined}>
      <TableRow className={sticky ? 'border-b-2 bg-card web:hover:bg-card' : undefined}
        style={sticky ? { position: 'sticky' as ViewStyle['position'], top: 0, zIndex: 1 } : undefined}>
        {visible.map((id) => { switch (id) {
          case 'avatar': return <TableHead key={id} className="w-16 flex-none" />;
          case 'id': return sortHead('id', 'ID');
          case 'firstName': return sortHead(id, 'First name');
          case 'lastName': return sortHead(id, 'Last name');
          case 'email': return sortHead(id, 'Email');
          case 'billing': case 'shipping': {
            const label = id === 'billing' ? 'Billing address' : 'Shipping address';
            return <TableHead key={id} {...widths.head(id, label)}><TableText numberOfLines={1}>{label}</TableText>{widths.handle(id, label)}</TableHead>;
          }
          case 'createdAt': return sortHead(id, 'Date created');
          case 'actions': return onOpen ? <TableHead key={id} className="w-10 flex-none" /> : null;
        } })}
      </TableRow></TableHeader>
      <TableBody>{rows.length === 0 ? <View testID="customers-table-empty" className="items-center py-10">{emptyState}</View> : rows.map((customer) => {
        const props = { ...rowProps(customer), className: 'flex-1 flex-row items-center' };
        const cell = `customer-cell-${customer.id}`;
        const cells = <>
          {widths.cells((id) => { switch (id) {
            case 'avatar': return <TableCell key={id} testID={`${cell}-avatar`} className="w-16 flex-none justify-center">
              <Avatar fallback={avatarInitials(customer.name)} tone="primary" />
            </TableCell>;
            case 'id': return <TableCell key={id} testID={`${cell}-id`}><Text numberOfLines={1} className="text-foreground">{customer.id}</Text></TableCell>;
            case 'firstName': return <TableCell key={id} testID={`${cell}-first`}><Text numberOfLines={1} className="text-foreground">{customer.firstName ?? ''}</Text></TableCell>;
            case 'lastName': return <TableCell key={id} testID={`${cell}-last`}><Text numberOfLines={1} className="text-foreground">{customer.lastName ?? ''}</Text></TableCell>;
            case 'email': return <TableCell key={id} testID={`${cell}-email`}><Text numberOfLines={1} className="text-foreground">{customer.email ?? ''}</Text></TableCell>;
            case 'billing': case 'shipping': return <TableCell key={id} testID={`${cell}-${id}`}>
              {customerAddressLines(customer[id]).map((line, index) => <Text key={index} className="text-foreground">{line}</Text>)}
            </TableCell>;
            case 'createdAt': return <TableCell key={id} testID={`${cell}-created`}><Text numberOfLines={1} className="text-foreground">{formatShortDay(customer.createdAt)}</Text></TableCell>;
            case 'actions': return onOpen ? <TableCell key={id} className="w-10 flex-none items-end">
              {chevronOpens ? <IconButton testID={`${props.testID}-open`}
                accessibilityLabel={`Open customer ${customer.name || customer.email || customer.phone || customer.id}`}
                onPress={() => onOpen(customer)}>
                <ChevronRightIcon size={20} />
              </IconButton> : <ChevronRightIcon size={20} className="text-muted-foreground" />}
            </TableCell> : null;
          } })}
        </>;
        return <TableRow key={customer.id} className={onOpen && chevronOpens ? 'web:hover:bg-transparent' : undefined}>
          {onOpen && !chevronOpens
            ? <Pressable {...props} className={`${props.className} active:bg-accent web:hover:bg-accent`} accessibilityRole="button" onPress={() => onOpen(customer)}>{cells}</Pressable>
            : <View {...props}>{cells}</View>}
        </TableRow>;
      })}</TableBody>
    </Table>
  );
}
