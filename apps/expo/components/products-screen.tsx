import { createContext, Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, View, useWindowDimensions } from 'react-native';
import { Circle, Path, Rect, Svg } from 'react-native-svg';
import { Redirect, router, Stack, useLocalSearchParams, usePathname } from 'expo-router';
import {
  Tooltip, TooltipContent, TooltipTrigger, productsScreenColumns,
  Button, Card, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, ChevronUpIcon, IconButton, ListRow, ProductEditSheet, ProductFilterBar, ProductList, ProductTable, SearchIcon, SearchInput, Text, XIcon, type ProductTableColumn,
} from '@tallyui/components';
import type { MedusaProductDocument } from '@tallyui/connector-medusa';
import { resolvePrice, type Cashier, type ProductEdit, type ProductTraits, type StockLevel } from '@tallyui/core';
import { catalogueEntries, listCategories, useProductEdit, type ProductEditController } from '@tallyui/pos';
import { Image } from '@tallyui/primitives';
import { AreaAccountButton, FrameMenuButton, useFrameMenu } from '../components/app-frame';
import { CatalogueRead } from '../components/catalogue-read';
import { CatalogueSyncButton, RefreshIcon } from '../components/catalogue-sync-button';
import { EdgeSwipeBack } from '../components/edge-swipe-back';
import { EmptyState } from '../components/empty-state';
import { ListSkeleton } from '../components/list-skeleton';
import { OfflineMark, useStoreOffline } from '../components/offline-mark';
import { ProductNotFoundSheet } from '../components/product-not-found-sheet';
import { ProductsAreaColumnsButton } from '../components/products-area-columns-settings';
import { EditableRegularPrice } from '../components/products-edit-price-cell';
import { EditableStockCount } from '../components/products-edit-stock-cell';
import { useJsonCopy } from '../components/record-json-view';
import { RefreshFailedToast } from '../components/refresh-failed-toast';
import { ScanToast, useScanToast } from '../components/scan-toast';
import { filterChipIcon } from '../components/filter-chip-icons';
import { PRODUCTS_COLLECTIONS_COPY, ProductsCategoriesChip, ProductsTagsChip } from '../components/products-tags-chip';
import { ProductsTaxChip } from '../components/products-tax-chip';
import { StripHeightContext } from '../components/store-refused';
import { StoreSettingsGate, type TillCatalogueLeafProps } from '../components/till-catalogue-gate';
import { useAreaSort } from '../lib/area-sort';
import { useCatalogueSnapshot } from '../lib/catalogue-snapshot';
import { formatRecordAge } from '../lib/format-date';
import { STOCK_EDIT_PLUGIN_CONTRACT } from '../lib/plugin-contract';
import { withStockEdit } from '../lib/stock-levels';
import {
  PRODUCTS_EDIT_DENIED,
  PRODUCT_SHEET_OFFLINE,
  filterPlaceRowsByOptions, PRODUCTS_NONE_WITH_OPTIONS, PRODUCTS_OPTION_NONE, PRODUCTS_OPTION_SEARCH,
  filterProductAreaRows, filterProductAreaRowsByCategory, filterProductAreaRowsByTag, filterProductAreaRowsByStockStatus,
  filterProductAreaRowsOnSale, listProductTags, productAreaItems, productAreaPlaceItems, productAreaProducts,
  productAreaRows, productAreaStockLine, productTypeIds, productsAdminNote, PRODUCTS_EMPTY, PRODUCTS_IN_STOCK_LABEL, PRODUCTS_LOADING, PRODUCTS_LOAD_FAILED, PRODUCTS_NONE_MATCH,
  emptyChannelCount, PRODUCTS_EMPTY_DESCRIPTION, PRODUCTS_NOT_IN_CHANNEL, PRODUCTS_NOT_IN_CHANNEL_DESCRIPTION, PRODUCTS_ON_SALE_LABEL, PRODUCTS_STOCK_FILTER_OPTIONS,
  PRODUCTS_SHOWING, PRODUCTS_VARIATIONS, STOCK_STATUS_DOTS, STOCK_STATUS_LABELS,
  filterProductAreaRowsByCollection, listProductCollections, productCollectionIds, searchOpensProduct, variationsFooterAt,
  type ProductAreaItem, type ProductAreaRow, type ProductTag,
} from '../lib/products-area';
import { DEFAULT_PRODUCTS_AREA_COLUMNS, useProductsAreaColumns } from '../lib/products-area-columns';
import { heldSettings } from '../lib/held-settings';
import { useProductSettings } from '../lib/product-settings';
import { useProductCollections } from '../lib/product-collections';
import { useProductPermissions } from '../lib/product-edit-permission';
import { useProductSheetEdit } from '../lib/product-sheet-edit';
import { useProductTypes } from '../lib/product-types';
import { defaultStorage } from '../lib/session';
import { useSession } from '../lib/session-context';
import { useStoredSettings } from '../lib/store-settings';
import { useAreaState } from '../lib/area-state';
import { countScanMatches } from '../lib/scan-code';
import { playScanFeedback } from '../lib/scan-feedback';
import { useScannerSettings } from '../lib/scanner-settings';
import { useAddressStep } from '../lib/use-address-step';
import { useDeviceScans } from '../lib/use-device-scans';
import { useEscapeBack } from '../lib/use-escape-back';
import { useHardwareBack } from '../lib/use-hardware-back';
import { useWedgeScan, useWedgeScanField } from '../lib/use-wedge-scan';

// The row's thumbnail, or v2's product-image-placeholder when the photo is missing or fails.
function ProductThumb({ row, phone }: { row: Pick<ProductAreaRow, 'id' | 'name' | 'imageUrl'>; phone?: boolean }) {
  const { imageUrl } = row;
  const [failed, setFailed] = useState<string | null>(null);
  const onError = useCallback(() => setFailed(imageUrl ?? null), [imageUrl]);
  const style = phone ? { width: 40, height: 40 } : { width: '100%' as const, height: 80 };
  return imageUrl && imageUrl !== failed
    ? <Image.Root source={{ uri: imageUrl }} onError={onError} alt={row.name} contentFit={phone ? 'cover' : 'contain'}
      className={phone ? 'rounded border border-border' : 'rounded'} style={style} testID={`product-image-${row.id}`} />
    : <View className="overflow-hidden rounded border border-border" style={style}
      testID={`product-image-placeholder-${row.id}`} aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Svg width="100%" height="100%" viewBox="0 0 150 150" preserveAspectRatio="xMidYMid slice">
        <Rect width={150} height={150} fill="#e5e7eb" />
        <Rect x={38} y={42} width={74} height={66} rx={5} fill="none" stroke="#9ca3af" strokeWidth={6} />
        <Circle cx={61} cy={64} r={7} fill="#9ca3af" />
        <Path d="m43 99 22-22 15 15 11-11 16 18" fill="none" stroke="#9ca3af" strokeWidth={6}
          strokeLinecap="round" strokeLinejoin="round" />
      </Svg>
    </View>;
}

type ProductItem = Extract<ProductAreaItem, { kind: 'product' }>;
type VariantItem = Extract<ProductAreaItem, { kind: 'variant' }>;
// Opens or closes a product row's variation sub-rows; the screen provides it, the columns render outside the screen.
const ToggleVariations = createContext<(productId: string, option?: Record<string, string>) => void>(() => {});
// v2's Open in place: the toggle opens the product in place instead, so it has no open state of its own.
const OpensInPlace = createContext(false);
type OptionChoices = Record<string, string>;
const ExpandedOptions = createContext<{ choices: Record<string, OptionChoices>; change: (id: string, next: OptionChoices) => void }>(
  { choices: {}, change: () => {} });

// The Product sub-switches (SKU, Barcode, Attributes); the screen provides its settings, as ToggleVariations.
const ProductLines = createContext<Record<'productSku' | 'productBarcode' | 'productAttributes' | 'actions', boolean>>(DEFAULT_PRODUCTS_AREA_COLUMNS);
const PriceRowPress = createContext<((row: ProductAreaItem) => void) | undefined>(undefined);
// The price edit controller (row 78), null while the user may not edit; the screen provides it, as ToggleVariations.
const ProductEditing = createContext<{ edit: ProductEditController | null; denied: boolean }>({ edit: null, denied: false });
const BarcodeEditing = createContext<ProductTableColumn['render'] | null>(null);
// A counted variant shows its number, any other its stock status in words.
const isCounted = (row: Pick<ProductAreaRow, 'stock' | 'stockStatus'>) => row.stock !== STOCK_STATUS_LABELS[row.stockStatus];
const StockEditing = createContext(false);
const ProductCategories = createContext<{ names: ReadonlyMap<string, string>; select: (id: string) => void }>({ names: new Map(), select: () => {} });
const ProductTags = createContext<{ names: ReadonlyMap<string, string>; select: (id: string) => void }>({ names: new Map(), select: () => {} });
const ProductCollections = createContext<{ names: ReadonlyMap<string, string>; select: (id: string) => void; variationIds: ReadonlySet<string> }>(
  { names: new Map(), select: () => {}, variationIds: new Set() });
const ProductStockFilter = createContext<(status: StockLevel['status']) => void>(() => {});

function CategoriesCell({ row }: { row: ProductAreaItem }) {
  const { names, select } = useContext(ProductCategories);
  const ids = row.categoryIds.filter((id) => names.has(id));
  return ids.length ? <Text numberOfLines={1} className="w-full text-sm">
    {ids.map((id, index) => <Fragment key={id}>{index ? ', ' : ''}<Text role="button" className="text-sm"
      testID={`product-category-${row.id}-${id}`} onPress={() => select(id)}>{names.get(id)}</Text></Fragment>)}</Text> : null;
}

function TagsCell({ row }: { row: ProductAreaItem }) {
  const { names, select } = useContext(ProductTags);
  const ids = row.tagIds.filter((id) => names.has(id));
  return ids.length ? <Text numberOfLines={1} className="text-sm"><Text className="text-sm text-muted-foreground">Tags </Text>
    {ids.map((id, index) => <Fragment key={id}>{index ? ', ' : ''}<Text role="button" className="text-sm"
      testID={`product-tag-${row.id}-${id}`} onPress={() => select(id)}>{names.get(id)}</Text></Fragment>)}</Text> : null;
}

function CollectionCell({ row }: { row: ProductAreaItem }) {
  const { names, select, variationIds } = useContext(ProductCollections);
  const id = row.collectionId;
  if (!id || (row.kind === 'variant' && variationIds.has(row.id))) return null;
  const title = names.get(id);
  return title ? <Text role="button" numberOfLines={1} className="text-sm"
    testID={`product-collection-${row.id}-${id}`} onPress={() => select(id)}>{title}</Text> : null;
}

// v2's cells/barcode.tsx, through TallyUI's Barcode column. Each variant row represents one variant.
const barcodeTraits: Pick<ProductTraits<ProductAreaItem>, 'getBarcode' | 'getVariantCount'> = {
  getBarcode: row => row.barcode || undefined,
  getVariantCount: () => 1,
};

// A nested Pressable keeps clicks on the input and its messages from opening the row.
function CellEditor({ children }: { children: React.ReactNode }) {
  if (useContext(ProductLines).actions) return children;
  return <Pressable accessible={false} tabIndex={-1} className="self-stretch">{children}</Pressable>;
}

function BarcodeCell({ row }: { row: ProductAreaItem }) {
  const render = useContext(BarcodeEditing);
  return row.kind === 'product' || !render ? <Text>{row.barcode}</Text> : <CellEditor>{render(row)}</CellEditor>;
}

function PriceCell({ row }: { row: ProductAreaItem }) {
  const select = useContext(PriceRowPress);
  const text = <Text className="tabular-nums">{row.price}</Text>;
  if (!row.priceTaxTooltip) return text;
  return <Tooltip>
    <TooltipTrigger asChild onPress={() => select?.(row)}>
      <Pressable role="none" tabIndex={0} className="items-end">{text}</Pressable>
    </TooltipTrigger>
    <TooltipContent><Text>{row.priceTaxTooltip}</Text></TooltipContent>
  </Tooltip>;
}

function StockCell({ row }: { row: ProductAreaItem }) {
  const { edit, denied } = useContext(ProductEditing), stockEdit = useContext(StockEditing);
  const offline = useStoreOffline();
  const counted = row.kind === 'variant' && isCounted(row);
  const locked = !counted ? undefined : denied ? PRODUCTS_EDIT_DENIED : edit && stockEdit && !offline ? row.stockLocked : undefined;
  const text = <Text className={locked ? 'tabular-nums text-muted-foreground' : 'tabular-nums'}
    testID={`product-stock-${row.id}`}>{row.stock}</Text>;
  if (locked) return <Tooltip>
    <TooltipTrigger asChild>
      <Pressable role="none" tabIndex={0} className="items-center">{text}</Pressable>
    </TooltipTrigger>
    <TooltipContent><Text>{locked}</Text></TooltipContent>
  </Tooltip>;
  return edit && stockEdit && counted && !row.stockLocked
    ? <CellEditor><EditableStockCount row={row} edit={edit} offline={offline} readOnly={text} /></CellEditor> : text;
}

// As in v2's status-filter-cell.tsx, pressing a known status filters the table to it.
function StockStatusCell({ row }: { row: ProductAreaItem }) {
  const select = useContext(ProductStockFilter);
  const option = PRODUCTS_STOCK_FILTER_OPTIONS.find((item) => item.value === row.stockStatus);
  const badge = <View className="max-w-full flex-row items-center gap-1.5" testID={`product-stock-status-${row.id}`}>
    <View className={`h-2 w-2 shrink-0 rounded-full ${STOCK_STATUS_DOTS[row.stockStatus]}`} />
    <Text numberOfLines={1} className={`shrink text-sm${row.stockStatus === 'unknown' ? ' text-muted-foreground' : ''}`}>
      {STOCK_STATUS_LABELS[row.stockStatus]}</Text>
  </View>;
  return option ? <Pressable testID={`product-stock-filter-${row.id}`} role="button" className="max-w-full"
    accessibilityLabel={`Filter by ${option.label}`} onPress={() => select(row.stockStatus)}>{badge}</Pressable> : badge;
}

// v2's Regular price: greyed beside a sale price, as v2's demo; an input on a variant row while the user may edit it.
function RegularPriceCell({ row }: { row: ProductAreaItem }) {
  const { edit, denied } = useContext(ProductEditing);
  const offline = useStoreOffline();
  const hint = denied && row.kind === 'variant';
  const text = <Text className={`tabular-nums${row.onSale || hint ? ' text-muted-foreground' : ''}`}
    testID={`product-regular-price-${row.id}`}>{row.regularPrice}</Text>;
  if (hint) return <Tooltip>
    <TooltipTrigger asChild>
      <Pressable role="none" tabIndex={0} className="items-end">{text}</Pressable>
    </TooltipTrigger>
    <TooltipContent><Text>{PRODUCTS_EDIT_DENIED}</Text></TooltipContent>
  </Tooltip>;
  return edit && row.kind === 'variant'
    ? <CellEditor><EditableRegularPrice row={row} edit={edit} offline={offline} readOnly={text} /></CellEditor> : text;
}

// A variant row's Product cell: its label, then a muted line per sub-switch that is on and has a value.
function VariantProductCell({ row }: { row: VariantItem }) {
  const on = useContext(ProductLines);
  const lines = [['sku', on.productSku, row.sku], ['barcode', on.productBarcode, row.barcode],
    ['attributes', on.productAttributes, row.attributes]] as const;
  return <View className={row.sub ? 'pl-6' : undefined}>
    <Text className="font-semibold">{row.label}</Text>
    {lines.map(([line, shown, value]) => shown && value
      ? <Text key={line} className="text-sm text-muted-foreground" testID={`product-line-${line}-${row.id}`}>{value}</Text> : null)}
  </View>;
}

// v2 shows a product option with this many values or fewer as a plain list, a longer one with a search box.
const OPTION_PLAIN_UP_TO = 10;

function OptionChips({ filters, prefix, chosen, onChange, compact }: {
  compact?: boolean;
  filters: ProductItem['optionFilters']; prefix: string; chosen: OptionChoices; onChange: (next: OptionChoices) => void;
}) {
  return <>{filters.map((filter) => {
    const id = `${prefix}-option-${filter.id}`;
    return <ProductsTagsChip key={filter.id} compact={compact} tags={filter.values} selectedId={chosen[filter.id] ?? null}
      onSelect={(value) => {
        const next = { ...chosen };
        if (value === null) delete next[filter.id]; else next[filter.id] = value;
        onChange(next);
      }} copy={{ id, item: `${id}-value`, icon: 'check', label: filter.title,
        chosen: filter.title, remove: `Remove ${filter.title}`, search: PRODUCTS_OPTION_SEARCH(filter.title), none: PRODUCTS_OPTION_NONE, titled: true,
        plainUpTo: OPTION_PLAIN_UP_TO }} />;
  })}</>;
}

// Expanded rows put the chevron before the count, pointing right while closed and down while open.
// Open in place puts the chevron after the count, always pointing right.
function VariationsToggle({ item }: { item: ProductItem }) {
  const toggle = useContext(ToggleVariations);
  const inPlace = useContext(OpensInPlace);
  const { choices, change } = useContext(ExpandedOptions);
  const open = item.open && !inPlace;
  const text = PRODUCTS_VARIATIONS(item.shown, item.variants.length);
  const chevron = <View className="text-muted-foreground">
    <ChevronDownIcon size={14} style={open ? undefined : { transform: [{ rotate: '-90deg' }] }} />
  </View>;
  return <><Pressable role="button" aria-expanded={inPlace ? undefined : open} testID={`product-variations-${item.id}`}
    accessibilityLabel={`${text}, ${item.name}`} onPress={() => toggle(item.id)}
    className="flex-row items-center self-start min-h-9 max-w-full rounded-md px-3 gap-2 web:hover:bg-accent active:bg-accent">
    {!inPlace && chevron}
    <Text className="text-sm text-muted-foreground">{text}</Text>
    {inPlace && chevron}
  </Pressable>
  {open && item.optionFilters.length ? <View className="flex-row items-start gap-2 pt-1" testID={`product-option-filters-${item.id}`}>
    <View className="flex-1 min-w-0 flex-row flex-wrap gap-2">
      <OptionChips filters={item.optionFilters} prefix={`product-${item.id}`} chosen={choices[item.id] ?? {}}
        onChange={(next) => change(item.id, next)} />
    </View>
    <IconButton size="sm" className="shrink-0" testID={`product-collapse-${item.id}`}
      accessibilityLabel={`Collapse, ${item.name}`} onPress={() => toggle(item.id)}>
      <ChevronUpIcon size={16} />
    </IconButton>
  </View> : null}</>;
}

// v2's variable-image.tsx toggles a product's variation rows from its thumbnail.
function VariableProductImage({ row }: { row: ProductItem }) {
  const toggle = useContext(ToggleVariations);
  const inPlace = useContext(OpensInPlace);
  const thumb = <ProductThumb row={row} />;
  if (inPlace) return thumb;
  return <Pressable role="button" testID={`product-image-toggle-${row.id}`} aria-expanded={row.open}
    accessibilityLabel={`${row.open ? 'Hide' : 'Show'} variations, ${row.name}`} onPress={() => toggle(row.id)}>
    {thumb}
  </Pressable>;
}

function RecordAge({ value, testID }: { value: string; testID: string }) {
  const [now = new Date(), setNow] = useState<Date>();
  const diff = now.getTime() - Date.parse(value);
  const recent = diff >= -60_000 && diff < 24 * 3_600_000;
  useEffect(() => {
    if (!recent) {
      setNow(undefined);
      return;
    }
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, [recent]);
  return <Text numberOfLines={1} testID={testID}>{formatRecordAge(value, now)}</Text>;
}

const COLUMNS: ProductTableColumn<ProductAreaItem>[] = [
  // v2's image column: no head label, not sortable.
  { id: 'image', header: 'Image', hideHeader: true, width: 96, render: (row) =>
    row.kind === 'product' ? <VariableProductImage row={row} />
      : row.sub ? <View className="pl-3"><ProductThumb row={row} /></View> : <ProductThumb row={row} /> },
  // The row's Medusa id (the variant's); long, so one line.
  { id: 'id', header: 'ID', flex: 2, sortValue: (row) => row.id, render: (row) => <Text numberOfLines={1}>{row.id}</Text> },
  // A product row: its name, its option lines and the variations toggle; a sub-row: the variant's title, indented.
  { id: 'name', header: 'Product', flex: 2.15, sortValue: (row) => row.kind === 'product' ? row.name : row.label, render: (row) =>
    row.kind === 'product' ? <View>
      <Text className="font-semibold" numberOfLines={1}>{row.name}</Text>
      <ToggleVariations.Consumer>{(toggle) => row.options.map(({ name, values }) =>
        <Text key={name} className="text-xs text-muted-foreground">{name}: {values.map((value, index) => {
          const filter = row.optionFilters.find((item) => item.title === name && item.values.some((entry) => entry.value === value));
          return <Fragment key={value}>{index ? <Text className="text-xs text-foreground">{', '}</Text> : null}{filter
            ? <Text role="button" className="text-xs text-primary" testID={`product-option-${row.id}-${name}-${value}`}
              accessibilityLabel={`${name}: ${value}, ${row.name}`} onPress={() => toggle(row.id, { [filter.id]: value })}>{value}</Text>
            : <Text className="text-xs text-foreground">{value}</Text>}</Fragment>;
        })}</Text>)}</ToggleVariations.Consumer>
      <VariationsToggle item={row} />
    </View> : <VariantProductCell row={row} /> },
  // The product's Medusa product type, on its product row and every variant row.
  { id: 'type', header: 'Type', flex: 1.5, sortValue: (row) => row.type,
    render: (row) => <Text numberOfLines={1} testID={`product-type-${row.id}`}>{row.type}</Text> },
  { id: 'sku', header: 'SKU', flex: 1.5, sortValue: (row) => row.sku, render: (row) => <Text>{row.sku}</Text> },
  { id: 'barcode', header: 'Barcode', flex: 2.5, sortValue: (row) => row.barcode, render: (row) => <BarcodeCell row={row} /> },
  { id: 'stock', header: 'Stock', align: 'center', flex: 1.4, sortValue: (row) => row.stockValue, render: (row) => <StockCell row={row} /> },
  { id: 'stockStatus', header: 'Stock Status', align: 'center', flex: 1.42, sortValue: (row) => STOCK_STATUS_LABELS[row.stockStatus], render: (row) =>
    <StockStatusCell row={row} /> },
  { id: 'category', header: 'Categories', flex: 1.42, sortValue: (row) => row.categories,
    render: (row) => <CategoriesCell row={row} /> },
  { id: 'tags', header: 'Tags', flex: 1.5, render: (row) => <TagsCell row={row} /> },
  { id: 'collection', header: 'Collection', flex: 1.5, render: (row) => <CollectionCell row={row} /> },
  { id: 'price', header: 'Price', align: 'right', flex: 1, sortValue: (row) => row.priceValue,
    render: (row) => <PriceCell row={row} /> },
  // The default columns' shares fit €129.99 and a stock of 1,234 at 768 px, and "Home & Gifts" at 1024 px.
  { id: 'regularPrice', header: 'Regular Price', align: 'right', flex: 2.2, render: (row) => <RegularPriceCell row={row} /> },
  { id: 'salePrice', header: 'Sale Price', align: 'right', flex: 1, render: (row) => {
    const missing = row.kind === 'variant' && !row.salePrice;
    return <Text className={missing ? 'tabular-nums text-muted-foreground' : 'tabular-nums'}
      testID={`product-sale-price-${row.id}`}>{missing ? '–' : row.salePrice}</Text>;
  } },
  { id: 'dateCreated', header: 'Date Created', flex: 1.5, sortValue: (row) => Date.parse(row.createdAt), render: (row) =>
    <RecordAge value={row.createdAt} testID={`product-created-${row.id}`} /> },
  { id: 'dateModified', header: 'Date Modified', flex: 1.5, render: (row) =>
    <RecordAge value={row.updatedAt} testID={`product-modified-${row.id}`} /> },
];

// v2 shows rows below 768 px, like the Sale: prices wrap in the table's narrow columns.
const PHONE_BREAKPOINT = 768;
// The first order of the table and the phone rows, which share the saved sort.
const NAME_SORT = { field: 'name', dir: 'asc' } as const;
const isField = (field: string) => COLUMNS.some(({ id, sortValue }) => id === field && sortValue !== undefined);

// The phone row's right side: the price over the stock line.
function PhonePriceStock({ row }: { row: Pick<ProductAreaRow, 'id' | 'price' | 'stock' | 'stockStatus'> }) {
  return <View className="items-end gap-1">
    <Text className="tabular-nums">{row.price}</Text>
    <View className="flex-row items-center gap-1.5" testID={`product-stock-status-${row.id}`}>
      <View className={`h-2 w-2 rounded-full ${STOCK_STATUS_DOTS[row.stockStatus]}`} />
      <Text className={`text-sm${row.stockStatus === 'unknown' ? ' text-muted-foreground' : ''}`}>{productAreaStockLine(row)}</Text>
    </View>
  </View>;
}

// As in v2, pressing the phone row opens the product or variation. The › stays the keyboard way in.
// A variation sub-row is indented under its product row and shows the variant's title.
function PhoneRow({ row, image, variation, onOpen }: { row: VariantItem; image: boolean; variation: boolean; onOpen: () => void }) {
  return <View testID={`product-list-row-${row.id}`}>
    <ListRow testID={`product-row-press-${row.id}`} role="none" accessible={false} tabIndex={-1} onPress={onOpen}
      className={row.sub ? 'border-b-0 pl-8' : 'border-b-0'} leading={image ? <ProductThumb row={row} phone /> : null}
      trailing={<><PhonePriceStock row={row} />
        <IconButton variant="ghost" size="sm" testID={`product-open-${row.id}`} accessibilityLabel={variation ? 'Open variation' : 'Open product'}
          onPress={onOpen}><ChevronRightIcon size={16} className="text-muted-foreground" /></IconButton>
      </>}>
      <Text numberOfLines={1}>{row.label}</Text>
      {row.sku ? <Text numberOfLines={1} className="text-sm text-muted-foreground">{row.sku}</Text> : null}
    </ListRow>
  </View>;
}

// v2's phone product row: the name with the variations toggle under it, the price range over the stock line.
function PhoneProductRow({ item, image, onOpen }: { item: ProductItem; image: boolean; onOpen: () => void }) {
  return <View testID={`product-list-row-${item.id}`}>
    <ListRow testID={`product-row-press-${item.id}`} role="none" accessible={false} tabIndex={-1} onPress={onOpen}
      className="border-b-0" leading={image ? <ProductThumb row={item} phone /> : null}
      trailing={<><PhonePriceStock row={item} />
        <IconButton variant="ghost" size="sm" testID={`product-open-${item.id}`} accessibilityLabel="Open product"
          onPress={onOpen}><ChevronRightIcon size={16} className="text-muted-foreground" /></IconButton>
      </>}>
      <Text numberOfLines={1}>{item.name}</Text>
      <VariationsToggle item={item} />
    </ListRow>
  </View>;
}

// A column's sort value for an item, as the table reads it.
const valueOf = (item: ProductAreaItem, field: string) => COLUMNS.find((column) => column.id === field)?.sortValue?.(item);

// A saved edit syncs the catalogue so the rows show it. Return the result unchanged and let errors propagate.
function useSyncOnSave(baseEdit: ProductEdit | undefined, syncCatalogue: (() => void) | undefined) {
  return useMemo<ProductEdit | undefined>(() => baseEdit && {
    read: (context, target) => baseEdit.read(context, target),
    update: async (context, target, change) => {
      const result = await baseEdit.update(context, target, change);
      if (result.status === 'saved') syncCatalogue?.();
      return result;
    },
  }, [baseEdit, syncCatalogue]);
}

// Medusa's product statuses as its admin names them. Any other text shows as it is stored.
const PRODUCT_STATUS_WORDS = new Map([['draft', 'Draft'], ['proposed', 'Proposed'], ['published', 'Published'], ['rejected', 'Rejected']]);

// The copy error sits in the footer, inside the dialog, and goes when the sheet closes.
function ProductSheet({ footer, offline, ...props }: React.ComponentProps<typeof ProductEditSheet> & { offline: boolean }) {
  const { copyText, toast } = useJsonCopy('product-edit-sheet-json-copy-error');
  return <ProductEditSheet {...props} copyText={copyText}
    footer={toast || footer || offline ? <View className="gap-2 sm:items-start">{toast}
      {offline ? <Text className="text-sm text-muted-foreground" testID="product-sheet-offline">{PRODUCT_SHEET_OFFLINE}</Text> : null}{footer}</View> : undefined} />;
}

// v2's Products area: the Sale's catalogue when the Sale holds one, else its own read of the same cache. Prices, stock
// and barcodes are edited in the table, and prices, stock, SKU, name, status and categories in the sheet, each by a user the
// store allows; everything else in Medusa Admin.
export default function ProductsAreaScreen() {
  const { session, signOut, reportUnauthorized, reportNoPosAccess, mergeCapabilities } = useSession();
  const snapshot = useCatalogueSnapshot();
  const [search, setSearch] = useAreaState(session, 'products.search', '');
  // v2: "On the Products and Orders screens, a scan goes into that screen's search box": a scan typed into the box,
  // or with nothing editable focused, becomes the search text without its prefix and suffix. It never touches a cart.
  const { settings: scannerSettings } = useScannerSettings(defaultStorage(), session?.baseUrl ?? '', session?.email ?? '');
  const scanToast = useScanToast();
  const pathname = usePathname();
  const onScan = (code: string) => {
    const count = ready ? countScanMatches(catalogueEntries([...ready.products], ready.traits), code) : 0;
    playScanFeedback(scannerSettings, count ? 'success' : 'failure');
    setSearch(code);
    const stillLoading = !loaded || loaded.status === 'loading' || loaded.syncing;
    scanToast.show(!count && stillLoading ? { kind: 'loading', code } : { kind: 'scanned', code, count });
  };
  const onTooShort = (code: string) => scanToast.show({ kind: 'too-short', code, minChars: scannerSettings.minChars });
  const onSearchKeyPress = useWedgeScanField(scannerSettings, onScan, onTooShort);
  // These filters last for this cashier's session.
  const [categoryIds, setCategoryIds] = useAreaState<string[]>(session, 'products.categories', []);
  const [tagId, selectTag] = useAreaState<string | null>(session, 'products.tag', null);
  const [collection, setCollection] = useAreaState<ProductTag | null>(session, 'products.collection', null);
  const [stockStatus, setStockStatus] = useAreaState<StockLevel['status'] | null>(session, 'products.stockStatus', null);
  const [onSaleOnly, setOnSaleOnly] = useAreaState(session, 'products.onSaleOnly', false);
  const columns = useProductsAreaColumns(heldSettings, session?.baseUrl ?? '', session?.email ?? '');
  // Retry remounts the read (a fresh useReplicatedProducts); the gate and its store settings stay.
  const [read, setRead] = useState(0);
  const retry = useCallback(() => setRead((count) => count + 1), []);
  const Leaf = useMemo(() => (props: TillCatalogueLeafProps) => <CatalogueRead owner="products" key={read} {...props} retry={retry} />, [read, retry]);
  const loaded = snapshot && session && snapshot.baseUrl === session.baseUrl ? snapshot : null;
  const ready = loaded?.status === 'ready' ? loaded : null;
  // The page shows a plain sentence, so the raw error goes to the console, once per different error.
  const loadError = loaded?.status === 'error' ? loaded.error : undefined;
  const warnedError = useRef<string>(undefined);
  useEffect(() => {
    if (loadError && loadError !== warnedError.current) console.warn('Could not load the catalogue:', loadError);
    if (loadError) warnedError.current = loadError;
  }, [loadError]);
  const retryLoad = loaded?.retry ?? loaded?.sync;
  const tax = useStoredSettings(session?.baseUrl ?? '');
  const [savedSort, setSort] = useAreaSort(heldSettings, session?.baseUrl ?? '', 'products', NAME_SORT, isField);
  const sort = savedSort ?? NAME_SORT;
  // Read product types from Medusa when the Type column shows or the list is sorted by Type.
  const typeIds = useMemo(() => ready ? productTypeIds(ready.products) : [], [ready]);
  const types = useProductTypes(session, typeIds, columns.settings.type || sort?.field === 'type');
  const rows = useMemo(() => ready ? productAreaRows(ready.products, ready.traits, ready.currency, types, ready.pricing) : [], [ready, types]);
  const products = useMemo(() => ready ? productAreaProducts(ready.products, ready.traits, ready.currency, types) : [], [ready, types]);
  const categories = useMemo(() => ready ? listCategories(ready.products, ready.traits) : [], [ready]);
  const categoryNames = useMemo(() => new Map(categories.map(({ id, name }) => [id, name])), [categories]);
  // Row 78: the Regular price edit, for a user the store allows (GET /tally/v1/permissions). editProducts is opt-in
  // in TallyUI, so the cashier carries it only on the store's yes; any other answer is an empty permission list.
  const { editProducts, editVariants, editProductDetails } = useProductPermissions(session);
  const cashier = useMemo<Cashier>(() => ({ id: session?.email ?? '', name: session?.name ?? session?.email ?? '',
    permissions: editProducts === 'allowed' ? ['editProducts'] : [] }), [session?.email, session?.name, editProducts]);
  // TallyUI's useProductEdit checks only editProducts, so map editVariants to it for barcodes and SKUs alone.
  const barcodeCashier = useMemo<Cashier>(() => ({ ...cashier,
    permissions: editVariants === 'allowed' ? ['editProducts'] : [] }), [cashier, editVariants]);
  // And editProductDetails for the name, status and categories in the sheet.
  const detailsCashier = useMemo<Cashier>(() => ({ ...cashier,
    permissions: editProductDetails === 'allowed' ? ['editProducts'] : [] }), [cashier, editProductDetails]);
  // A variant row's id is its variant id; its product is the catalogue document holding it.
  const owners = useMemo(() => new Map(ready ? catalogueEntries([...ready.products], ready.traits).map(({ product, variant }) =>
    [variant.id, ready.traits.getId ? ready.traits.getId(product) : (product as { id: string }).id] as const) : []), [ready]);
  const variationIds = useMemo(() => new Set(products.flatMap((product) => product.variants.map(({ id }) => id))), [products]);
  const { productId, variantId } = useLocalSearchParams();
  const [openProductId, setOpenProductId] = useState(() => typeof productId === 'string' && productId ? productId : null);
  const [openVariantId, setOpenVariantId] = useState(() => typeof variantId === 'string' && variantId ? variantId : undefined);
  const [restoring, setRestoring] = useState(openProductId !== null);
  const [sheetSyncPressed, setSheetSyncPressed] = useState(false);
  // syncNow can leave the pull synced throughout. Only a state or completion time change clears the press.
  const lastSyncedAt = ready?.lastSyncedAt?.getTime();
  useEffect(() => {
    if (ready?.pullState === 'synced') setSheetSyncPressed(false);
  }, [ready?.pullState, lastSyncedAt]);
  const sheetSyncFailed = sheetSyncPressed && (ready?.pullState === 'offline' || ready?.pullState === 'error');
  const [notFoundSearch, setNotFoundSearch] = useState<string | null>(null);
  // As in v2, the browser's Back closes a product opened from the list, and Forward shows it again. A product still awaited
  // counts as open: the address names it already, so opening another then replaces it. The step's functions read refs only,
  // so the callbacks below leave it out of their dependencies.
  const step = useAddressStep({ path: '/products', active: pathname === '/products', keys: ['productId', 'variantId'],
    open: openProductId !== null, onStep: params => {
      if (params?.productId) openProduct(params.productId, params.variantId);
      else if (openProductId !== null) closeProduct();
    } });
  const openProduct = useCallback((id: string | undefined, variationId?: string) => {
    if (id === undefined) return;
    setSheetSyncPressed(false);
    setRestoring(false);
    setNotFoundSearch(null);
    setOpenProductId(id);
    setOpenVariantId(variationId);
    step.open();
    router.setParams(variationId || openVariantId ? { productId: id, variantId: variationId } : { productId: id });
  }, [openVariantId]);
  const closeProduct = useCallback(() => {
    setSheetSyncPressed(false);
    setRestoring(false);
    setNotFoundSearch(null);
    setOpenProductId(null);
    setOpenVariantId(undefined);
    router.setParams(openVariantId || notFoundSearch !== null ? { productId: undefined, variantId: undefined } : { productId: undefined });
    step.close();
  }, [openVariantId, notFoundSearch]);
  const productDoc = openProductId === null ? undefined : ready?.products.find((doc) =>
    (ready.traits.getId ? ready.traits.getId(doc) : (doc as { id: string }).id) === openProductId);
  const variationName = openVariantId ? rows.find(({ id }) => id === openVariantId)?.name : undefined;
  const traits = ready?.traits;
  const currency = ready?.currency;
  const openSheet = useMemo(() => {
    if (!productDoc || !traits) return;
    let doc = productDoc;
    let json: unknown = productDoc;
    const sheetTraits = { ...traits };
    const variants = (productDoc as MedusaProductDocument).variants;
    if (openVariantId) {
      const variant = variants?.find(({ id }) => id === openVariantId);
      if (!variant || variationName === undefined) return;
      doc = { ...productDoc, variants: [variant] };
      json = variant;
      sheetTraits.getName = () => variationName;
    } else if (variants && variants.length > 1) sheetTraits.getPrices = () => [];
    if (!resolvePrice(sheetTraits.getPrices(doc, { currency }), currency)?.was) sheetTraits.salePrices = false;
    // As in v2 every product has a Status row. The status is the product's own, so a variation shows none.
    const status = openVariantId ? undefined : (productDoc as MedusaProductDocument).status;
    return { doc, json, traits: sheetTraits, status: status ? PRODUCT_STATUS_WORDS.get(status) ?? status : undefined };
  }, [productDoc, traits, currency, openVariantId, variationName]);
  const scansActive = pathname === '/products' && !(ready && openSheet);
  useWedgeScan(scansActive, scannerSettings, onScan, onTooShort);
  useDeviceScans(scansActive, onScan);
  useEffect(() => {
    if (openProductId === null) return;
    if (openSheet) {
      if (restoring) setRestoring(false);
      if (notFoundSearch !== null) setNotFoundSearch(null);
      return;
    }
    if (notFoundSearch !== null) {
      if (search !== notFoundSearch) closeProduct();
      return;
    }
    // Only the initial address can be waiting for a product still arriving in the first pull.
    if (restoring && (!ready || ready.pullState === 'connecting' || ready.pullState === 'syncing')) return;
    if (restoring && ready?.pullState === 'synced') {
      setNotFoundSearch(search);
      return;
    }
    closeProduct();
  }, [openProductId, openSheet, restoring, ready, closeProduct, notFoundSearch, search]);
  const openRow = useCallback((row: ProductAreaItem) => {
    if (row.kind === 'product') openProduct(row.id);
    else openProduct(owners.get(row.id), variationIds.has(row.id) ? row.id : undefined);
  }, [openProduct, owners, variationIds]);
  // v2's products.tsx calls this pressWhenActionsHidden.
  const onSelect = columns.settings.actions ? undefined : openRow;
  const tableColumns = useMemo(() => columns.order.filter((id) => columns.settings[id])
    .flatMap<ProductTableColumn<ProductAreaItem>>((orderId) => orderId === 'actions' ? {
      id: 'actions', header: 'Actions', hideHeader: true, width: 56, // TallyUI's ACTION_WIDTH; fits the sm IconButton (32) and px-3 padding.
      render: (row) => {
        const variation = row.kind === 'variant' && variationIds.has(row.id);
        return <IconButton variant="ghost" size="sm" testID={`product-open-${row.id}`}
          accessibilityLabel={variation ? 'Open variation' : 'Open product'}
          onPress={() => openRow(row)}>
          <ChevronRightIcon size={16} /></IconButton>;
      },
    } : COLUMNS.filter(({ id }) => id === orderId)), [columns.order, columns.settings, variationIds, openRow]);
  const targetOf = useCallback((doc: unknown) => {
    const item = doc as ProductAreaItem;
    const productId = item?.kind === 'variant' ? owners.get(item.id) : undefined;
    return productId ? { productId, variantId: item.id } : null;
  }, [owners]);
  const stockEdit = (session?.capabilities?.pluginContract ?? 0) >= STOCK_EDIT_PLUGIN_CONTRACT;
  const [stockSetup, setStockSetup] = useState<string>();
  const baseEdit = useMemo(() => stockEdit && session && ready?.productEdit ? withStockEdit(ready.productEdit, session, undefined, setStockSetup) : ready?.productEdit,
    [stockEdit, session, ready?.productEdit]);
  const productEdit = useSyncOnSave(baseEdit, ready?.sync);
  const edit = useProductEdit({ productEdit, context: ready?.syncContext ?? null, cashier, targetOf });
  const barcodeEdit = useSyncOnSave(ready?.productEdit, ready?.sync);
  const barcodeController = useProductEdit({ productEdit: barcodeEdit, context: ready?.syncContext ?? null, cashier: barcodeCashier, targetOf });
  const detailsController = useProductEdit({ productEdit: barcodeEdit, context: ready?.syncContext ?? null, cashier: detailsCashier, targetOf });
  const offline = useStoreOffline();
  const sheetVariants = (productDoc as MedusaProductDocument | undefined)?.variants;
  const sheetVariantId = openVariantId ?? (sheetVariants?.length === 1 ? sheetVariants[0].id : undefined);
  const sheetRow = sheetVariantId ? rows.find(({ id }) => id === sheetVariantId) : undefined;
  // The sheet edits through the table's controllers, so both show one state. A product with several variants has no variant part,
  // and an opened variation no product part. TallyUI takes a target with a variantId for a variation, so a product's leaves it out.
  const productTarget = openProductId === null ? null : { productId: openProductId };
  const variantTarget = productTarget && sheetRow ? { ...productTarget, variantId: sheetRow.id } : null;
  const sheetEdit = useProductSheetEdit([
    { controller: offline ? null : edit, target: variantTarget,
      fields: stockEdit && sheetRow && isCounted(sheetRow) && !sheetRow.stockLocked ? ['basePrice', 'stockOnHand'] : ['basePrice'] },
    { controller: offline ? null : barcodeController, target: variantTarget, fields: ['sku'] },
    { controller: offline ? null : detailsController, target: openVariantId ? null : productTarget, fields: ['name', 'status', 'categories'] },
  ], openVariantId ? variantTarget : productTarget);
  const renderBarcode = useMemo(() => barcodeController && productsScreenColumns(barcodeTraits as ProductTraits, undefined,
    { edit: barcodeController, barcode: {} }).find(column => column.id === 'barcode')!.render, [barcodeController]);
  // A chosen category no longer in the catalogue counts as not chosen; with none chosen every product is listed.
  const activeCategoryIds = useMemo(() => categoryIds.filter((id) => categoryNames.has(id)), [categoryIds, categoryNames]);
  const tags = useMemo(() => ready ? listProductTags(ready.products) : [], [ready]);
  const tagNames = useMemo(() => new Map(tags.map(({ id, value }) => [id, value])), [tags]);
  // A chosen tag no longer in the catalogue counts as none, as the category does.
  const activeTag = tags.find((tag) => tag.id === tagId) ?? null;
  const activeTagId = activeTag?.id ?? null;
  // Keep the selected title with its id so the first rows are filtered while Medusa supplies the titles.
  const collectionIds = useMemo(() => ready ? productCollectionIds(ready.products) : [], [ready]);
  const collectionTitles = useProductCollections(session?.baseUrl, collectionIds);
  const collectionNames = useMemo(() => collection && !collectionTitles.has(collection.id)
    ? new Map(collectionTitles).set(collection.id, collection.value) : collectionTitles, [collectionTitles, collection]);
  const collections = useMemo(() => ready ? listProductCollections(ready.products, collectionNames) : [], [ready, collectionNames]);
  const activeCollection = collections.find((item) => item.id === collection?.id) ?? null;
  const activeCollectionId = activeCollection?.id ?? null;
  const activeFilterCount = [onSaleOnly, stockStatus, activeCategoryIds.length, activeTagId, activeCollectionId].filter(Boolean).length;
  const chipRows = useMemo(() => filterProductAreaRowsByStockStatus(filterProductAreaRowsByCollection(
    filterProductAreaRowsByTag(filterProductAreaRowsByCategory(filterProductAreaRowsOnSale(rows, products, onSaleOnly), activeCategoryIds),
      activeTagId), activeCollectionId), stockStatus),
  [rows, products, activeCategoryIds, activeTagId, activeCollectionId, stockStatus, onSaleOnly]);
  const items = useMemo(() => filterProductAreaRows(chipRows, search), [chipRows, search]);
  // v2's Variations choice is the Sale's own setting: 'list' opens a product in place, 'popover' is Expanded rows here.
  const { settings: productSettings, save: saveProductSettings } = useProductSettings(heldSettings, session?.baseUrl ?? '');
  const inPlace = productSettings.variations === 'list';
  // The product open in place, for this visit only; one gone from the catalogue shows the list again.
  const [placeId, setPlaceId] = useState<string | null>(null);
  const [placeSearch, setPlaceSearch] = useState('');
  const [placeSearchRemoved, setPlaceSearchRemoved] = useState(false);
  const [placeOpenedByOption, setPlaceOpenedByOption] = useState(false);
  // v2's option filters in place belong to this product visit.
  const [placeOptions, setPlaceOptions] = useState<Record<string, string>>({});
  const openPlace = useCallback((id: string | null, options?: Record<string, string>) => {
    setPlaceId(id);
    setPlaceSearch(search);
    setPlaceOpenedByOption(options !== undefined);
    setPlaceSearchRemoved(false);
    setPlaceOptions(options ?? {});
  }, [search]);
  // v2: a search change closes the product in place; restoring it does not reopen it.
  if (placeId !== null && search !== placeSearch) openPlace(null);
  const place = useMemo(() => inPlace && placeId ? products.find((product) => product.id === placeId) ?? null : null,
    [inPlace, placeId, products]);
  const placeBack = useRef<View>(null);
  useEffect(() => {
    if (placeId && Platform.OS === 'web') (placeBack.current as unknown as HTMLElement)?.focus({ preventScroll: true });
  }, [placeId]);
  // On web, v2's Esc goes back as the Products link does.
  useEscapeBack(pathname === '/products' && place !== null, () => openPlace(null));
  useHardwareBack(pathname === '/products' && place !== null, () => openPlace(null));
  // In Expanded rows a product row opens on an explicit choice, else while the search needs one of its variations (a typed or
  // scanned SKU shows its sub-row); a search its own name matches leaves it closed, as v2's. Kept for this visit only.
  // Open in place has no choices: its list shows the found variations whenever the search has text.
  const [openChoices, setOpenChoices] = useState<Record<string, boolean>>({});
  const [expandedOptions, setExpandedOptions] = useState<Record<string, OptionChoices>>({});
  const searching = search.trim() !== '';
  const searchOpened = useMemo(() => new Set(products.filter(({ name }) => searchOpensProduct(name, search)).map(({ id }) => id)),
    [products, search]);
  const isOpen = useCallback((id: string) => inPlace ? searching : openChoices[id] ?? searchOpened.has(id),
    [inPlace, openChoices, searching, searchOpened]);
  // A row can close by toggle or when the search clears. A row option opens it in the same step.
  if (!inPlace && Object.keys(expandedOptions).some((id) => !isOpen(id))) {
    setExpandedOptions(Object.fromEntries(Object.entries(expandedOptions).filter(([id]) => isOpen(id))));
  }
  // As in v2, opening a product's variations reads its stock again. How many reads run per product, for the phone's arrow.
  const refreshStock = ready?.refreshStock;
  const [stockReads, setStockReads] = useState<Record<string, number>>({});
  const readStock = useCallback((id: string) => {
    if (!refreshStock) return;
    const count = (by: number) => setStockReads((reads) => ({ ...reads, [id]: (reads[id] ?? 0) + by }));
    count(1);
    void refreshStock([id]).finally(() => count(-1));
  }, [refreshStock]);
  const toggleVariations = useCallback((id: string, option?: Record<string, string>) => {
    if (inPlace || !isOpen(id)) readStock(id);
    if (inPlace) openPlace(id, option);
    else {
      if (option) {
        setSearch('');
        setExpandedOptions((choices) => ({ ...choices, [id]: { ...choices[id], ...option } }));
      }
      setOpenChoices((choices) => ({ ...choices, [id]: option ? true : !isOpen(id) }));
    }
  }, [inPlace, isOpen, openPlace, readStock, setSearch]);
  const phone = useWindowDimensions().width < PHONE_BREAKPOINT;
  // Opened by an option, or with its search chip removed, the product shows its rows without the search.
  const ignoreSearch = place !== null && (placeOpenedByOption || placeSearchRemoved);
  // Category, Tags, Collection and On Sale are about the list behind the open product.
  const placeStockRows = useMemo(() => {
    if (!place) return [];
    const variantIds = new Set(place.variants.map(({ id }) => id));
    return filterProductAreaRowsByStockStatus(rows.filter((row) => variantIds.has(row.id)), stockStatus);
  }, [place, rows, stockStatus]);
  const placeRows = useMemo(() => ignoreSearch ? placeStockRows : filterProductAreaRows(placeStockRows, search), [ignoreSearch, placeStockRows, search]);
  const narrowed = useMemo(() => place ? filterPlaceRowsByOptions(placeRows, place, placeOptions) : placeRows, [placeRows, place, placeOptions]);
  const optionsEmptiedPlace = placeRows.length > 0 && narrowed.length === 0;
  const expandedProducts = useMemo(() => inPlace ? products : products.map((product) => {
    const chosen = expandedOptions[product.id];
    if (!chosen) return product;
    const matches = filterPlaceRowsByOptions(items, product, chosen);
    return matches === items ? product : { ...product, optionMatches: new Set(matches.map((row) => row.id)) };
  }), [inPlace, products, expandedOptions, items]);
  const listItems = useMemo(() => place ? productAreaPlaceItems(narrowed, place)
    : productAreaItems(items, expandedProducts, sort, isOpen, valueOf, stockStatus), [place, narrowed, items, expandedProducts, sort, isOpen, stockStatus]);
  const shown = listItems.reduce((count, item) => count + (item.kind === 'product' || !item.sub ? 1 : 0), 0);
  const total = rows.reduce((count, row) => count + (variationIds.has(row.id) ? 0 : 1), products.length);
  // v2's Products has no title bar on a wide window; a phone keeps the header for the drawer's Menu.
  const openMenu = useFrameMenu();
  // Without a header the sign-in / refused strip lies over the top of the screen (as on the Sale screen).
  const topInset = useContext(StripHeightContext);
  if (!session) return <Redirect href="/login" />;
  const selectCollection = (id: string | null) => setCollection(collections.find((item) => item.id === id) ?? null);
  const resetFilters = () => {
    setOnSaleOnly(false);
    setStockStatus(null);
    setCollection(null);
    selectTag(null);
    setCategoryIds([]);
  };
  // One cache per store and pricing context: the area reads only while the Sale holds no catalogue for this store.
  const saleHolds = loaded?.owner === 'sale';
  // As in v2, Clear and Refresh clears the search and every filter.
  const clearAndRefresh = () => {
    ready?.clearAndRefresh?.();
    scanToast.clear();
    setSearch('');
    resetFilters();
  };
  const query = ignoreSearch ? '' : search.trim();
  const showPlaceSearch = !!place && !!query && placeRows.length < placeStockRows.length;
  const parts = [query && `“${query}”`, PRODUCTS_STOCK_FILTER_OPTIONS.find((option) => option.value === stockStatus)?.label,
    ...(place ? [] : [onSaleOnly && PRODUCTS_ON_SALE_LABEL,
      ...activeCategoryIds.map((id) => categoryNames.get(id)), activeTag?.value, activeCollection?.value])].filter((part): part is string => !!part);
  const outsideChannel = ready ? emptyChannelCount(ready) : 0;
  const emptyState = query || (!optionsEmptiedPlace && parts.length) ? <View className="items-center gap-2 py-12">
    <SearchIcon size={32} className="text-muted-foreground" />
    <Text className="text-center text-foreground" testID="products-no-match">{PRODUCTS_NONE_MATCH(place ? place.variants.length : total, parts)}</Text>
    <Button variant="ghost" size="sm" testID="products-clear-filters" onPress={() => {
      setSearch('');
      resetFilters();
    }}><Text className="text-muted-foreground">Clear filters</Text></Button>
  </View> : optionsEmptiedPlace ? <Text className="text-center text-muted-foreground">{PRODUCTS_NONE_WITH_OPTIONS}</Text>
    : <EmptyState testID="products-empty" title={outsideChannel ? PRODUCTS_NOT_IN_CHANNEL : PRODUCTS_EMPTY}
      description={outsideChannel ? PRODUCTS_NOT_IN_CHANNEL_DESCRIPTION(outsideChannel) : PRODUCTS_EMPTY_DESCRIPTION} />;
  // As in v2, the option band sits under the tablet's column heads, above the phone list, and on top when nothing matches.
  const filters = place && (place.optionFilters.length || showPlaceSearch) ? { filterSlot: <View
    testID="products-place-options" className="min-h-9 flex-row flex-wrap items-center gap-2">
    {showPlaceSearch ? <View testID="products-place-search" className="h-8 flex-row items-center rounded-full border border-primary/30 bg-primary/10 pl-3">
      <SearchIcon size={16} className="text-primary" />
      <Text className="pl-1.5 pr-[3px] text-sm text-primary">{query}</Text>
      <Pressable testID="products-place-search-remove" role="button" accessibilityLabel="Remove search"
        hitSlop={{ top: 6, bottom: 6, left: 8, right: 8 }} onPress={() => setPlaceSearchRemoved(true)}
        className="h-8 items-center justify-center pl-[3px] pr-3 text-primary">
        <XIcon size={14} />
      </Pressable>
    </View> : null}
    <OptionChips compact filters={place.optionFilters} prefix="products" chosen={placeOptions} onChange={setPlaceOptions} />
  </View> } : {};
  const syncingRows = ready?.syncing && place === null && listItems.length === 0;
  const loadingRows = loaded?.status === 'loading' || syncingRows
    ? <View className="flex-1" testID={syncingRows ? 'products-syncing-rows' : 'products-loading'}>
      {phone ? <ListSkeleton label={PRODUCTS_LOADING} /> :
        <Card className="mx-4 flex-1 overflow-hidden" accessibilityRole="progressbar" accessibilityLabel={PRODUCTS_LOADING} aria-busy>
          <ProductTable loading items={[]} sort={sort} onSortChange={setSort}
            columns={syncingRows ? tableColumns as ProductTableColumn[] : tableColumns.map((column) => ({ ...column, sortValue: undefined }))} />
        </Card>}
    </View> : null;
  return <ExpandedOptions.Provider value={{ choices: expandedOptions, change: (id, next) => setExpandedOptions((choices) => ({ ...choices, [id]: next })) }}>
  <ToggleVariations.Provider value={toggleVariations}><OpensInPlace.Provider value={inPlace}><ProductLines.Provider value={columns.settings}>
  <ProductCategories.Provider value={{ names: categoryNames, select: (id) => setCategoryIds([id]) }}>
  <ProductTags.Provider value={{ names: tagNames, select: selectTag }}>
  <ProductCollections.Provider value={{ names: collectionNames, select: selectCollection, variationIds }}>
  <ProductStockFilter.Provider value={(status) => setStockStatus(status)}>
  <ProductEditing.Provider value={{ edit, denied: editProducts === 'denied' }}>
  <BarcodeEditing.Provider value={offline ? null : renderBarcode}>
  <StockEditing.Provider value={stockEdit}>
  <View className="flex-1 bg-background" role="main" aria-label="Products">
    <Stack.Screen options={{ title: 'Products', headerShown: !!openMenu, headerLeft: () => <FrameMenuButton />, headerRight: () => <View className="pr-4"><AreaAccountButton /></View> }} />
    <View className="flex-row items-center gap-2 px-4 pb-2" style={{ paddingTop: 16 + topInset }}>
      <OfflineMark testID="products-offline" />
      <View className="min-w-0 flex-1">
        <SearchInput className={phone ? 'w-full' : 'w-full max-w-[640px]'} value={search} onChangeText={setSearch}
          onKeyPress={onSearchKeyPress} placeholder="Search Products" accessibilityLabel="Search Products" testID="products-search" />
      </View>
      <ProductsAreaColumnsButton {...columns} reset={() => {
        // v2 resets the sort along with the columns.
        columns.reset();
        setSort(NAME_SORT);
      }} phone={phone} variations={productSettings.variations} onVariationsChange={(variations) => {
        if (variations === productSettings.variations) return;
        openPlace(null);
        setOpenChoices({});
        setExpandedOptions({});
        saveProductSettings({ ...productSettings, variations });
      }} />
      {!openMenu && <AreaAccountButton />}
    </View>
    {/* The whole row scrolls sideways. */}
    {ready ? <ScrollView horizontal showsHorizontalScrollIndicator={false} testID="products-filter-row"
      style={{ flexGrow: 0 }} contentContainerClassName="flex-row items-center gap-2 px-4 py-2">
      <View style={{ flexShrink: 0 }}>
        <ProductFilterBar chips={['onSale']} value={{ inStock: false, featured: false, onSale: onSaleOnly }}
          order={['stock', 'onSale']}
          chipIcon={filterChipIcon}
          groupIcon={(id) => id === 'stock' ? filterChipIcon('inStock') : null}
          onChange={(next) => setOnSaleOnly(next.onSale)}
          termGroups={[{ id: 'stock', label: PRODUCTS_IN_STOCK_LABEL, options: PRODUCTS_STOCK_FILTER_OPTIONS, value: stockStatus ?? undefined,
            onChange: (value) => setStockStatus((value as StockLevel['status'] | undefined) ?? null) }]} />
      </View>
      {categories.length || tags.length || collections.length ? <View className="shrink-0 flex-row gap-2">
        {categories.length ? <ProductsCategoriesChip categories={categories.map(({ id, name }) => ({ id, value: name }))}
          selectedIds={activeCategoryIds} onChange={setCategoryIds} /> : null}
        {tags.length ? <ProductsTagsChip tags={tags} selectedId={activeTagId} onSelect={selectTag} /> : null}
        {collections.length ? <ProductsTagsChip tags={collections} selectedId={activeCollectionId}
          onSelect={selectCollection}
          copy={PRODUCTS_COLLECTIONS_COPY} /> : null}
      </View> : null}
      {activeFilterCount >= 2 && <Button size="sm" variant="ghost" testID="products-filter-clear-all" onPress={resetFilters}>
        <Text>Clear all</Text>
      </Button>}
    </ScrollView> : null}
    <View className="px-4 pb-2">
      <Text className="text-sm text-muted-foreground" testID="products-admin-note">
        {productsAdminNote({ prices: !!edit && !offline, stock: stockEdit, barcodes: !phone && !!barcodeController && !offline,
          details: !!detailsController && !offline })}
      </Text>
      {stockEdit && stockSetup ? <Text className="text-sm text-muted-foreground" testID="products-stock-setup">{stockSetup}</Text> : null}
    </View>
    {/* Always here, so opening or leaving a product keeps the list mounted. */}
    <EdgeSwipeBack testID="products-place-swipe" enabled={pathname === '/products' && place !== null} onBack={() => openPlace(null)}>
    {/* v2's Open in place: a Products back link, then the product's name; the search, chips and sort stay as they were. */}
    {ready && place ? <View className="min-h-11 flex-row flex-wrap items-center gap-1 px-4 pb-2" testID="products-place">
      <Pressable ref={placeBack} role="button" testID="products-place-back" onPress={() => openPlace(null)}
        className="min-h-11 items-center justify-center">
        {(state) => <View className={`flex-row items-center gap-1 rounded-md px-2 py-1 ${state.pressed || ('hovered' in state && state.hovered) ? 'bg-muted' : ''}`}>
          {phone ? <ChevronLeftIcon size={16} aria-hidden /> : null}
          <Text className="font-medium text-foreground">Products</Text>
        </View>}
      </Pressable>
      {phone ? null : <ChevronRightIcon size={14} className="text-muted-foreground" aria-hidden />}
      <Text className="min-w-0 shrink font-semibold text-foreground" testID="products-place-name">{place.name}</Text>
    </View> : null}
    {saleHolds ? null : <StoreSettingsGate key={session.baseUrl} session={session} signOut={signOut} onUnauthorized={reportUnauthorized}
      onNoPosAccess={reportNoPosAccess} onCapabilities={mergeCapabilities} Leaf={Leaf} />}
    {loadingRows}
    {ready && !syncingRows && phone ? <ProductList testID="products-list" items={listItems} emptyState={emptyState} {...filters}
      renderItem={(item: ProductAreaItem, index) => {
        const footer = variationsFooterAt(listItems, index);
        const variation = variationIds.has(item.id);
        const row = item.kind === 'product'
          ? <PhoneProductRow item={item} image={columns.settings.image} onOpen={() => openProduct(item.id)} />
          : <PhoneRow row={item} image={columns.settings.image} variation={variation}
            onOpen={() => openProduct(owners.get(item.id), variation ? item.id : undefined)} />;
        const reading = !!footer && !!stockReads[footer.productId];
        return footer ? <>{row}
          <View className={`flex-row items-center justify-end border-b border-border pl-4 ${refreshStock ? 'pr-0.5' : 'pr-4'}`}>
            <Text testID={`products-variations-showing-${footer.productId}`} className="py-2 text-right text-xs text-muted-foreground">
              {`Showing ${footer.shown.toLocaleString()} of ${footer.total.toLocaleString()}`}
            </Text>
            {refreshStock ? <IconButton testID={`products-variations-sync-${footer.productId}`} className="h-11 w-11"
              accessibilityLabel="Sync variations" aria-busy={reading} onPress={() => { if (!reading) readStock(footer.productId); }}>
              <View testID={`products-variations-sync-${footer.productId}-glyph`}
                className={`text-muted-foreground ${reading ? 'animate-spin' : ''}`}><RefreshIcon size={16} /></View>
            </IconButton> : null}
          </View>
        </> : row;
      }} /> : null}
    {/* v2's table sits in a bordered box, inset as the search row; its phone rows run full width. */}
    {ready && !syncingRows && !phone ? <Card testID="products-table-card" className="mx-4 flex-1 overflow-hidden">
      <PriceRowPress.Provider value={onSelect}><ProductTable testID="products-table" items={listItems}
        columns={place ? tableColumns.map((column) => ({ ...column, sortValue: undefined, resizable: false })) : tableColumns as ProductTableColumn[]}
        resizableColumns onSelect={onSelect}
        // v2 alternates between ascending and descending on the same heading.
        sort={place ? null : sort} onSortChange={place ? undefined : (next) => setSort(next ?? { field: sort.field, dir: 'asc' })}
        sortItems={false} emptyState={emptyState} filterPlacement="belowHeader" {...filters} /></PriceRowPress.Provider>
    </Card> : null}
    {loaded?.status === 'error' ? <View className="flex-1 items-center justify-center gap-4 px-4">
      <Text role="alert" className="text-center text-destructive" testID="products-error">{PRODUCTS_LOAD_FAILED}</Text>
      {retryLoad ? <Button variant="outline" testID="products-retry" disabled={loaded.syncing} onPress={retryLoad}><Text>Retry</Text></Button> : null}
    </View> : null}
    </EdgeSwipeBack>
    {notFoundSearch !== null && !openSheet ? <ProductNotFoundSheet variation={!!openVariantId && !!productDoc} onClose={closeProduct} /> : null}
    {ready && openSheet ? <ProductSheet doc={openSheet.doc} json={openSheet.json} traits={openSheet.traits} edit={sheetEdit} taxClasses={ready.taxClasses} open
      offline={offline && !!((variantTarget && (edit ?? barcodeController)) || (!openVariantId && detailsController))}
      readOnlyStatus={openSheet.status} readOnlyVariant={openVariantId !== undefined}
      footer={ready.sync ? <>
        {sheetSyncFailed && <RefreshFailedToast testID="product-sheet-sync-failed" title="Couldn't refresh."
          description="The copy on this device is unchanged. Check your connection and try again." />}
        <Button testID="product-sheet-sync" variant="outline" className="h-11"
          disabled={ready.syncing} onPress={() => { setSheetSyncPressed(true); ready.sync?.(); }}>
          <Text>Sync</Text>
        </Button>
      </> : undefined}
      context={{ currency: ready.currency }} onOpenChange={(open) => { if (!open) closeProduct(); }} /> : null}
    {/* v2's "Showing n of m" counts top-level products after search and chips out of all sellable products.
      An open product in place counts its remaining variants out of all its variants. */}
    {ready ? <View className="flex-row items-center justify-end gap-1 px-4 py-2" testID="products-footer">
      <ProductsTaxChip {...tax} />
      <Text testID="products-count" numberOfLines={1} className="ml-auto shrink-0 text-sm text-muted-foreground tabular-nums">{place ? PRODUCTS_SHOWING(listItems.length, place.variants.length)
        : PRODUCTS_SHOWING(shown, total)}</Text>
      {ready.sync && ready.clearAndRefresh
        ? <CatalogueSyncButton onSync={ready.sync} onClearAndRefresh={clearAndRefresh} syncing={!!ready.syncing} /> : null}
    </View> : null}
    <View pointerEvents="box-none" className="absolute inset-x-0 top-2 items-center gap-2 px-2">
      {scanToast.toast ? <ScanToast toast={scanToast.toast} /> : null}
    </View>
  </View></StockEditing.Provider></BarcodeEditing.Provider></ProductEditing.Provider></ProductStockFilter.Provider></ProductCollections.Provider></ProductTags.Provider></ProductCategories.Provider></ProductLines.Provider></OpensInPlace.Provider></ToggleVariations.Provider>
  </ExpandedOptions.Provider>;
}
