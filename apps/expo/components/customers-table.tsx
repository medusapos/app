import { useState } from 'react';
import { Pressable, ScrollView, View, useWindowDimensions } from 'react-native';
import {
  Avatar, avatarInitials, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Text as TableText,
} from '@tallyui/components';
import type { Customer } from '@tallyui/core';
import { sortProducts, type ProductSort } from '@tallyui/pos';
import { customerAddressLines } from '../lib/customer-address-lines';
import { DEFAULT_CUSTOMER_COLUMNS, type CustomerColumnSettings } from '../lib/customer-columns';
import { formatShortDay } from '../lib/format-date';
import { AppText as Text } from './app-text';
import { PHONE_BREAKPOINT } from './orders-table';

type SortField = 'firstName' | 'lastName' | 'email' | 'createdAt';
// v2's opening order for the customers table.
export const DEFAULT_CUSTOMER_SORT: ProductSort = { field: 'lastName', dir: 'asc' };

// v2's customers table, with a multi-line billing address. Below PHONE_BREAKPOINT it is v2's phone list instead: one row
// per customer, avatar, name over email, phone at the right, as Products' and Orders' phone rows.
export function CustomersTable({ customers, onOpen, columns = DEFAULT_CUSTOMER_COLUMNS }: {
  customers: Customer[]; onOpen?: (customer: Customer) => void; columns?: CustomerColumnSettings;
}) {
  const [sort, setSort] = useState<ProductSort | null>(DEFAULT_CUSTOMER_SORT);
  const phone = useWindowDimensions().width < PHONE_BREAKPOINT;
  if (customers.length === 0) return null;
  // Never sort by a column the cashier has hidden.
  const activeSort = sort && columns[sort.field as SortField] ? sort : null;
  const rows = sortProducts(customers, activeSort, (customer, field) => customer[field as SortField]);
  const rowProps = (customer: Customer) => ({ testID: `customer-row-${customer.id}`,
    accessibilityLabel: [customer.name, customer.email, customer.phone].filter(Boolean).join(', ') });
  // A phone has no sort headers, so its rows keep the opening order.
  if (phone) return <View testID="customers-phone-list">{rows.map((customer) => {
    const title = customer.name || (columns.email ? customer.email : '') || customer.phone || '';
    const line = `customer-line-${customer.id}`;
    const body = <>
      {columns.avatar ? <Avatar fallback={avatarInitials(customer.name)} tone="primary" size="md" /> : null}
      <View className="min-w-0 flex-1">
        <Text testID={`${line}-name`} numberOfLines={1} className="text-foreground">{title}</Text>
        {columns.email && customer.email && customer.email !== title
          ? <Text testID={`${line}-email`} numberOfLines={1} className="text-sm text-muted-foreground">{customer.email}</Text> : null}
      </View>
      {customer.phone && customer.phone !== title ? <Text testID={`${line}-phone`} className="shrink-0 text-sm text-muted-foreground">{customer.phone}</Text> : null}
      {onOpen ? <Text className="text-muted-foreground">›</Text> : null}
    </>;
    const className = 'flex-row items-center gap-3 border-b border-border px-4 py-3';
    return onOpen
      ? <Pressable key={customer.id} {...rowProps(customer)} className={className} accessibilityRole="button" onPress={() => onOpen(customer)}>{body}</Pressable>
      : <View key={customer.id} {...rowProps(customer)} className={className}>{body}</View>;
  })}</View>;
  const sortHead = (field: SortField, label: string, className?: string) => {
    const dir = activeSort?.field === field ? activeSort.dir : null;
    return <TableHead className={className} aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}>
      <Pressable accessibilityRole="button" accessibilityLabel={`Sort by ${label}`} testID={`customers-sort-${field}`}
        onPress={() => setSort(sort?.field === field ? { field, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { field, dir: 'asc' })}>
        <TableText>{label}{dir === 'asc' ? ' ▲' : dir === 'desc' ? ' ▼' : ''}</TableText>
      </Pressable>
    </TableHead>;
  };
  return <ScrollView horizontal contentContainerClassName="grow">
    <Table testID="customers-table" className="min-w-[960px] w-full">
      <TableHeader><TableRow>
        {columns.avatar ? <TableHead className="w-16 flex-none" /> : null}
        {columns.firstName ? sortHead('firstName', 'First name') : null}
        {columns.lastName ? sortHead('lastName', 'Last name') : null}
        {columns.email ? sortHead('email', 'Email', 'flex-[2]') : null}
        {columns.billing ? <TableHead className="flex-[2]"><TableText>Billing address</TableText></TableHead> : null}
        {columns.createdAt ? sortHead('createdAt', 'Date created') : null}
        {onOpen ? <TableHead className="w-10 flex-none" /> : null}
      </TableRow></TableHeader>
      <TableBody>{rows.map((customer) => {
        const props = { ...rowProps(customer), className: 'flex-1 flex-row items-center' };
        const cell = `customer-cell-${customer.id}`;
        const cells = <>
          {columns.avatar ? <TableCell className="w-16 flex-none justify-center">
            <Avatar fallback={avatarInitials(customer.name)} tone="primary" />
          </TableCell> : null}
          {columns.firstName ? <TableCell testID={`${cell}-first`}><Text className="text-foreground">{customer.firstName ?? ''}</Text></TableCell> : null}
          {columns.lastName ? <TableCell testID={`${cell}-last`}><Text className="text-foreground">{customer.lastName ?? ''}</Text></TableCell> : null}
          {columns.email ? <TableCell testID={`${cell}-email`} className="flex-[2]"><Text className="text-foreground">{customer.email ?? ''}</Text></TableCell> : null}
          {columns.billing ? <TableCell testID={`${cell}-billing`} className="flex-[2]">
            {customerAddressLines(customer.billing).map((line, index) => <Text key={index} className="text-foreground">{line}</Text>)}
          </TableCell> : null}
          {columns.createdAt ? <TableCell testID={`${cell}-created`}><Text className="text-foreground">{formatShortDay(customer.createdAt)}</Text></TableCell> : null}
          {onOpen ? <TableCell className="w-10 flex-none items-end"><Text className="text-muted-foreground">›</Text></TableCell> : null}
        </>;
        return <TableRow key={customer.id}>
          {onOpen
            ? <Pressable {...props} accessibilityRole="button" onPress={() => onOpen(customer)}>{cells}</Pressable>
            : <View {...props}>{cells}</View>}
        </TableRow>;
      })}</TableBody>
    </Table>
  </ScrollView>;
}
