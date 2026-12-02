import type { User } from 'firebase/auth';

export interface Product {
  productId: string;
  name: string;
  sku?: string;
  description?: string;
  category?: string;
  price: number;
  stockQuantity: number;
  reservedQuantity: number;
  unit: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProductInput {
  name: string;
  sku?: string;
  description?: string;
  category?: string;
  price: number;
  stockQuantity: number;
  unit: string;
  isActive: boolean;
}

export type ProductUpdate = Partial<ProductInput>;

const API_BASE_URL = 'http://localhost:5000/api';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

async function request(
  user: User,
  businessId: string,
  productPath: string,
  init?: RequestInit,
): Promise<unknown> {
  const token = await user.getIdToken();
  const response = await fetch(
    `${API_BASE_URL}/businesses/${encodeURIComponent(businessId)}/products${productPath}`,
    {
      ...init,
      headers: {
        ...init?.headers,
        Authorization: `Bearer ${token}`,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
    },
  );

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error('The server returned an invalid response.');
  }

  if (!response.ok) {
    const message = isRecord(payload) && typeof payload.message === 'string'
      ? payload.message
      : 'The product request failed.';
    throw new Error(message);
  }
  return payload;
}

function parseProduct(value: unknown): Product {
  if (
    !isRecord(value) ||
    typeof value.productId !== 'string' ||
    typeof value.name !== 'string' ||
    !(value.sku === undefined || typeof value.sku === 'string') ||
    !(value.description === undefined || typeof value.description === 'string') ||
    !(value.category === undefined || typeof value.category === 'string') ||
    typeof value.price !== 'number' ||
    !Number.isFinite(value.price) ||
    typeof value.stockQuantity !== 'number' ||
    !Number.isInteger(value.stockQuantity) ||
    typeof value.reservedQuantity !== 'number' ||
    !Number.isInteger(value.reservedQuantity) ||
    value.reservedQuantity < 0 ||
    value.reservedQuantity > value.stockQuantity ||
    typeof value.unit !== 'string' ||
    typeof value.isActive !== 'boolean' ||
    typeof value.createdAt !== 'string' ||
    typeof value.updatedAt !== 'string'
  ) {
    throw new Error('The server returned invalid product data.');
  }

  return {
    productId: value.productId,
    name: value.name,
    ...(typeof value.sku === 'string' ? { sku: value.sku } : {}),
    ...(typeof value.description === 'string' ? { description: value.description } : {}),
    ...(typeof value.category === 'string' ? { category: value.category } : {}),
    price: value.price,
    stockQuantity: value.stockQuantity,
    reservedQuantity: value.reservedQuantity,
    unit: value.unit,
    isActive: value.isActive,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

export async function listProducts(user: User, businessId: string): Promise<Product[]> {
  const payload = await request(user, businessId, '');
  if (!isRecord(payload) || !Array.isArray(payload.products)) {
    throw new Error('The server returned invalid product data.');
  }
  return payload.products.map(parseProduct);
}

export async function createProduct(
  user: User,
  businessId: string,
  input: ProductInput,
): Promise<Product> {
  const payload = await request(user, businessId, '', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  if (!isRecord(payload)) {
    throw new Error('The server returned invalid product data.');
  }
  return parseProduct(payload.product);
}

export async function updateProduct(
  user: User,
  businessId: string,
  productId: string,
  input: ProductUpdate,
): Promise<Product> {
  const payload = await request(user, businessId, `/${encodeURIComponent(productId)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
  if (!isRecord(payload)) {
    throw new Error('The server returned invalid product data.');
  }
  return parseProduct(payload.product);
}

export async function deleteProduct(
  user: User,
  businessId: string,
  productId: string,
): Promise<void> {
  await request(user, businessId, `/${encodeURIComponent(productId)}`, {
    method: 'DELETE',
  });
}
