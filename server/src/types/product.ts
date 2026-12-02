export interface CreateProductInput {
  name: string;
  sku?: string;
  description?: string;
  category?: string;
  price: number;
  stockQuantity: number;
  unit: string;
  isActive: boolean;
}

export type UpdateProductInput = Partial<CreateProductInput>;

export interface ProductRecord extends CreateProductInput {
  productId: string;
  reservedQuantity: number;
  createdAt: string;
  updatedAt: string;
}
