import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { productRecordSchema } from '../schemas/product';
import type { CreateProductInput, ProductRecord, UpdateProductInput } from '../types/product';
import { logSafeFirestoreError } from '../utils/safe-error-diagnostic';

export interface ProductStore {
  createProduct(businessId: string, input: CreateProductInput): Promise<ProductRecord>;
  listProducts(businessId: string): Promise<ProductRecord[]>;
  getProduct(businessId: string, productId: string): Promise<ProductRecord | null>;
  updateProduct(
    businessId: string,
    productId: string,
    input: UpdateProductInput,
  ): Promise<ProductRecord | null>;
  deleteProduct(businessId: string, productId: string): Promise<boolean>;
}

export class ReservedInventoryConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReservedInventoryConflictError';
  }
}

export class FirestoreProductStore implements ProductStore {
  constructor(
    private readonly db: Firestore,
    private readonly projectId = 'unknown',
  ) {}

  private async runFirestoreOperation<T>(
    operation: string,
    action: () => Promise<T>,
  ): Promise<T> {
    try {
      return await action();
    } catch (error: unknown) {
      logSafeFirestoreError({
        projectId: this.projectId,
        databaseId: this.db.databaseId,
        operation,
      }, error);
      throw error;
    }
  }

  private productCollection(businessId: string) {
    return this.db.collection('businesses').doc(businessId).collection('products');
  }

  private fromSnapshot(
    snapshot: FirebaseFirestore.DocumentSnapshot,
  ): ProductRecord {
    const data = snapshot.data();
    if (!snapshot.exists || !data) {
      throw new Error('Product document was not found.');
    }

    const createdAt = data.createdAt;
    const updatedAt = data.updatedAt;
    if (!(createdAt instanceof Timestamp) || !(updatedAt instanceof Timestamp)) {
      throw new Error('Stored product timestamps are invalid.');
    }

    return productRecordSchema.parse({
      ...data,
      productId: snapshot.id,
      reservedQuantity: data.reservedQuantity === undefined ? 0 : data.reservedQuantity,
      createdAt: createdAt.toDate().toISOString(),
      updatedAt: updatedAt.toDate().toISOString(),
    });
  }

  async createProduct(businessId: string, input: CreateProductInput): Promise<ProductRecord> {
    const productRef = this.productCollection(businessId).doc();
    const productData = {
      name: input.name,
      ...(input.sku === undefined ? {} : { sku: input.sku }),
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.category === undefined ? {} : { category: input.category }),
      price: input.price,
      stockQuantity: input.stockQuantity,
      reservedQuantity: 0,
      unit: input.unit,
      isActive: input.isActive,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };

    await this.runFirestoreOperation(
      'products.create',
      () => productRef.create(productData),
    );
    const snapshot = await this.runFirestoreOperation(
      'products.get-after-create',
      () => productRef.get(),
    );
    return this.fromSnapshot(snapshot);
  }

  async listProducts(businessId: string): Promise<ProductRecord[]> {
    const snapshot = await this.runFirestoreOperation(
      'products.list',
      () => this.productCollection(businessId).get(),
    );
    return snapshot.docs
      .map((product) => this.fromSnapshot(product))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async getProduct(businessId: string, productId: string): Promise<ProductRecord | null> {
    const snapshot = await this.runFirestoreOperation(
      'products.get',
      () => this.productCollection(businessId).doc(productId).get(),
    );
    return snapshot.exists ? this.fromSnapshot(snapshot) : null;
  }

  async updateProduct(
    businessId: string,
    productId: string,
    input: UpdateProductInput,
  ): Promise<ProductRecord | null> {
    const productRef = this.productCollection(businessId).doc(productId);
    const exists = await this.runFirestoreOperation(
      'products.update',
      () => this.db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(productRef);
        if (!snapshot.exists) {
          return false;
        }

        const stockQuantity = snapshot.get('stockQuantity');
        const storedReservedQuantity = snapshot.get('reservedQuantity');
        const reservedQuantity = storedReservedQuantity === undefined
          ? 0
          : storedReservedQuantity;
        if (
          typeof stockQuantity !== 'number' ||
          !Number.isSafeInteger(stockQuantity) ||
          stockQuantity < 0 ||
          typeof reservedQuantity !== 'number' ||
          !Number.isSafeInteger(reservedQuantity) ||
          reservedQuantity < 0 ||
          reservedQuantity > stockQuantity
        ) {
          throw new ReservedInventoryConflictError(
            'Stored inventory is inconsistent and cannot be updated.',
          );
        }
        if (
          input.stockQuantity !== undefined &&
          input.stockQuantity < reservedQuantity
        ) {
          throw new ReservedInventoryConflictError(
            'Stock quantity cannot be lower than reserved inventory.',
          );
        }

        transaction.update(productRef, {
          ...input,
          updatedAt: FieldValue.serverTimestamp(),
        });
        return true;
      }),
    );
    if (!exists) {
      return null;
    }

    const snapshot = await this.runFirestoreOperation(
      'products.get-after-update',
      () => productRef.get(),
    );
    return snapshot.exists ? this.fromSnapshot(snapshot) : null;
  }

  async deleteProduct(businessId: string, productId: string): Promise<boolean> {
    const productRef = this.productCollection(businessId).doc(productId);
    return this.runFirestoreOperation(
      'products.delete',
      () => this.db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(productRef);
        if (!snapshot.exists) {
          return false;
        }
        const storedReservedQuantity = snapshot.get('reservedQuantity');
        const reservedQuantity = storedReservedQuantity === undefined
          ? 0
          : storedReservedQuantity;
        if (
          typeof reservedQuantity !== 'number' ||
          !Number.isSafeInteger(reservedQuantity) ||
          reservedQuantity < 0
        ) {
          throw new ReservedInventoryConflictError(
            'Stored inventory is inconsistent and cannot be deleted.',
          );
        }
        if (reservedQuantity > 0) {
          throw new ReservedInventoryConflictError(
            'A product with reserved inventory cannot be deleted.',
          );
        }
        transaction.delete(productRef);
        return true;
      }),
    );
  }
}
