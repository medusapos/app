import { useCallback, useEffect, useState } from 'react';
import { columnDropIndex, loadColumnOrder, moveColumn } from './column-order';
import type { SessionStorage } from './session';

// The Products table's optional columns, in v2's order (Image first); the Product (name) column always shows.
export type ProductsAreaColumn = 'image' | 'id' | 'type' | 'sku' | 'barcode' | 'stock' | 'stockStatus' | 'category' | 'tags' | 'price'
  | 'regularPrice' | 'salePrice' | 'dateCreated' | 'dateModified';
export const PRODUCTS_AREA_COLUMNS: { id: ProductsAreaColumn; label: string }[] = [
  { id: 'image', label: 'Image' }, { id: 'id', label: 'ID' }, { id: 'type', label: 'Type' }, { id: 'sku', label: 'SKU' },
  { id: 'barcode', label: 'Barcode' }, { id: 'stock', label: 'Stock' },
  { id: 'stockStatus', label: 'Stock status' }, { id: 'category', label: 'Category' }, { id: 'tags', label: 'Tags' }, { id: 'price', label: 'Price' },
  { id: 'regularPrice', label: 'Regular price' }, { id: 'salePrice', label: 'Sale price' },
  { id: 'dateCreated', label: 'Date Created' }, { id: 'dateModified', label: 'Date Modified' },
];
// v2's sub-switches under Product: extra lines in a variant row's Product cell, apart from the SKU and Barcode columns.
export type ProductsAreaProductLine = 'productSku' | 'productBarcode' | 'productAttributes';
export const PRODUCTS_AREA_PRODUCT_LINES: { id: ProductsAreaProductLine; label: string }[] = [
  { id: 'productSku', label: 'SKU' }, { id: 'productBarcode', label: 'Barcode' }, { id: 'productAttributes', label: 'Attributes' },
];
export type ProductsAreaColumnSettings = Record<ProductsAreaColumn | ProductsAreaProductLine, boolean>;
// v2's Products table (initial-settings.json, products/index.mdx) starts with ID, Type, SKU, Barcode, Tags, dates and the Product lines off.
export const DEFAULT_PRODUCTS_AREA_COLUMNS: ProductsAreaColumnSettings = {
  image: true, id: false, type: false, sku: false, barcode: false, stock: true, stockStatus: true, category: true, tags: false, price: true,
  regularPrice: true, salePrice: true, productSku: false, productBarcode: false, productAttributes: false,
  dateCreated: false, dateModified: false,
};
const PREFIX = 'medusapos.products-area-columns.';

export function loadProductsAreaColumns(storage: SessionStorage | null, baseUrl: string): ProductsAreaColumnSettings {
  try {
    const value: unknown = JSON.parse(storage?.getItem(PREFIX + baseUrl) ?? 'null');
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return DEFAULT_PRODUCTS_AREA_COLUMNS;
    const valid = Object.entries(value).every(([id, on]) =>
      [...PRODUCTS_AREA_COLUMNS, ...PRODUCTS_AREA_PRODUCT_LINES].some((column) => column.id === id) && typeof on === 'boolean');
    return valid ? { ...DEFAULT_PRODUCTS_AREA_COLUMNS, ...(value as Partial<ProductsAreaColumnSettings>) } : DEFAULT_PRODUCTS_AREA_COLUMNS;
  } catch { return DEFAULT_PRODUCTS_AREA_COLUMNS; }
}

// Every switch may be off: the Product column still shows.
export function saveProductsAreaColumns(storage: SessionStorage | null, baseUrl: string, settings: ProductsAreaColumnSettings): void {
  storage?.setItem(PREFIX + baseUrl, JSON.stringify(settings));
}

// The table's column order, Product included, kept apart from the switches: v2's order, Product after ID.
export type ProductsAreaOrderedColumn = ProductsAreaColumn | 'name';
export const DEFAULT_PRODUCTS_AREA_COLUMN_ORDER: ProductsAreaOrderedColumn[] = [
  'image', 'id', 'name', 'type', 'sku', 'barcode', 'stock', 'stockStatus', 'category', 'tags', 'price', 'regularPrice', 'salePrice',
  'dateCreated', 'dateModified',
];
const ORDER_PREFIX = 'medusapos.products-area-column-order.';

// Known ids in stored order, without repeats; a missing one (a column added later) goes back at its default index.
export function loadProductsAreaColumnOrder(storage: SessionStorage | null, baseUrl: string): ProductsAreaOrderedColumn[] {
  return loadColumnOrder(storage, ORDER_PREFIX + baseUrl, DEFAULT_PRODUCTS_AREA_COLUMN_ORDER);
}

export const moveProductsAreaColumn = moveColumn<ProductsAreaOrderedColumn>;

// A dragged row lands after every other row whose centre its moved centre has passed.
export const productsAreaDropIndex = columnDropIndex;

const listeners = new Set<() => void>();
export function useProductsAreaColumns(storage: SessionStorage | null, baseUrl: string): {
  settings: ProductsAreaColumnSettings; save: (next: ProductsAreaColumnSettings) => void; reset: () => void;
  order: ProductsAreaOrderedColumn[]; saveOrder: (next: ProductsAreaOrderedColumn[]) => void;
} {
  const [settings, setSettings] = useState(() => loadProductsAreaColumns(storage, baseUrl));
  const [order, setOrder] = useState(() => loadProductsAreaColumnOrder(storage, baseUrl));
  useEffect(() => {
    const reload = () => { setSettings(loadProductsAreaColumns(storage, baseUrl)); setOrder(loadProductsAreaColumnOrder(storage, baseUrl)); };
    reload(); listeners.add(reload);
    return () => { listeners.delete(reload); };
  }, [storage, baseUrl]);
  const save = useCallback((next: ProductsAreaColumnSettings) => {
    saveProductsAreaColumns(storage, baseUrl, next); listeners.forEach((listener) => listener());
  }, [storage, baseUrl]);
  const saveOrder = useCallback((next: ProductsAreaOrderedColumn[]) => {
    storage?.setItem(ORDER_PREFIX + baseUrl, JSON.stringify(next)); listeners.forEach((listener) => listener());
  }, [storage, baseUrl]);
  const reset = useCallback(() => { save(DEFAULT_PRODUCTS_AREA_COLUMNS); saveOrder(DEFAULT_PRODUCTS_AREA_COLUMN_ORDER); }, [save, saveOrder]);
  return { settings, save, reset, order, saveOrder };
}
