// The one import() target for screens (lib/later-screens.ts). Metro moves a module that two async chunks share into
// __common, which index.html loads up front, so a second target would bring most of this code back before the first
// screen. One chunk also means that once it is in memory, no sale, payment, print or refund waits on the network for code.
export { default as SaleScreen } from './sale-screen';
export { default as ProductsScreen } from './products-screen';
export { default as OrdersScreen } from './orders-screen';
export { default as CustomersScreen } from './customers-screen';
export { default as CouponsScreen } from './coupons-screen';
export { default as ReportsScreen } from './reports-screen';
export { default as SettingsScreen } from './settings-screen';
export { default as HealthScreen } from './health-screen';
export { default as DisplayScreen } from './display-screen';
