// Everything the first screen (demo card or sign-in) and the layout around it use of @tallyui/components. Metro does not
// tree-shake, so one import from the package puts all of it in the JavaScript index.html loads; the web build therefore
// takes first-screen.web.ts, which names each file. tsc, vitest and native use this file. tests/first-screen.test.ts
// keeps the two lists equal.
export {
  ActivityHeartbeatIcon, AlertCircleIcon, AlertTriangleIcon, Avatar, Button, Card, CashRegisterIcon, ChartLineIcon,
  CheckIcon, createSvgIcon, Dialog, DialogBody, DialogContent, DialogTitle, DiscountIcon, FontProvider, GiftIcon,
  I18nProvider, ICON_SETS, ICON_SETTINGS, IconButton, IconSetProvider, Input, InputField, Label, LiveTabScreen, NavDrawer, NavRail,
  RadioGroup, RadioGroupItem, ReceiptIcon, resolveIconSet, ScaleProvider, SearchIcon, SettingsGroup, SettingsIcon,
  SettingsRow, SheetInsetProvider, ShoppingCartIcon, Text, Toast, ToastClose, ToastDescription, ToastTitle, ToneDisc,
  useFontType, UsersIcon, XIcon,
} from '@tallyui/components';
