import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type { User } from 'firebase/auth';
import type { BusinessWithRole } from '../lib/business-api';
import {
  createProduct,
  deleteProduct,
  listProducts,
  updateProduct,
  type Product,
  type ProductInput,
} from '../lib/product-api';
import './ProductsPage.css';

interface ProductsPageProps {
  user: User;
  business: BusinessWithRole;
  onBack: () => void;
}

interface ProductFormValues {
  name: string;
  sku: string;
  description: string;
  category: string;
  price: string;
  stockQuantity: string;
  unit: string;
  isActive: boolean;
}

interface ProductFormProps {
  initialProduct?: Product;
  saving: boolean;
  error: string;
  onCancel: () => void;
  onSubmit: (input: ProductInput) => Promise<void>;
}

function getInitialForm(product?: Product): ProductFormValues {
  return {
    name: product?.name ?? '',
    sku: product?.sku ?? '',
    description: product?.description ?? '',
    category: product?.category ?? '',
    price: product ? String(product.price) : '',
    stockQuantity: product ? String(product.stockQuantity) : '',
    unit: product?.unit ?? 'piece',
    isActive: product?.isActive ?? true,
  };
}

function ProductForm({
  initialProduct,
  saving,
  error,
  onCancel,
  onSubmit,
}: ProductFormProps) {
  const [values, setValues] = useState<ProductFormValues>(() => getInitialForm(initialProduct));
  const [validationError, setValidationError] = useState('');

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setValidationError('');

    const price = Number(values.price);
    const stockQuantity = Number(values.stockQuantity);
    if (!values.name.trim()) {
      setValidationError('Product name is required.');
      return;
    }
    if (!values.price.trim() || !Number.isFinite(price) || price < 0) {
      setValidationError('Enter a valid non-negative price.');
      return;
    }
    if (
      !values.stockQuantity.trim() ||
      !Number.isInteger(stockQuantity) ||
      stockQuantity < 0
    ) {
      setValidationError('Enter a non-negative whole-number stock quantity.');
      return;
    }
    if (!values.unit.trim()) {
      setValidationError('Unit is required.');
      return;
    }

    const input: ProductInput = {
      name: values.name.trim(),
      price,
      stockQuantity,
      unit: values.unit.trim(),
      isActive: values.isActive,
    };
    if (values.sku.trim() || initialProduct) input.sku = values.sku.trim();
    if (values.description.trim() || initialProduct) input.description = values.description.trim();
    if (values.category.trim() || initialProduct) input.category = values.category.trim();
    await onSubmit(input);
  };

  const updateValue = <K extends keyof ProductFormValues>(
    key: K,
    value: ProductFormValues[K],
  ) => {
    setValues((current) => ({ ...current, [key]: value }));
  };

  return (
    <form className="product-form" onSubmit={handleSubmit}>
      <h3>{initialProduct ? 'Edit product' : 'Add product'}</h3>
      {(validationError || error) && (
        <div className="product-alert product-alert-error" role="alert">
          {validationError || error}
        </div>
      )}
      <div className="product-form-grid">
        <label>
          Product name <span aria-hidden="true">*</span>
          <input
            value={values.name}
            onChange={(event) => updateValue('name', event.target.value)}
            maxLength={160}
            required
          />
        </label>
        <label>
          SKU
          <input
            value={values.sku}
            onChange={(event) => updateValue('sku', event.target.value)}
            maxLength={80}
          />
        </label>
        <label>
          Category
          <input
            value={values.category}
            onChange={(event) => updateValue('category', event.target.value)}
            maxLength={100}
          />
        </label>
        <label>
          Unit <span aria-hidden="true">*</span>
          <input
            value={values.unit}
            onChange={(event) => updateValue('unit', event.target.value)}
            maxLength={40}
            required
          />
        </label>
        <label>
          Price (NPR) <span aria-hidden="true">*</span>
          <input
            type="number"
            min="0"
            step="0.01"
            value={values.price}
            onChange={(event) => updateValue('price', event.target.value)}
            required
          />
        </label>
        <label>
          Stock quantity <span aria-hidden="true">*</span>
          <input
            type="number"
            min="0"
            step="1"
            value={values.stockQuantity}
            onChange={(event) => updateValue('stockQuantity', event.target.value)}
            required
          />
        </label>
        <label className="product-form-wide">
          Description
          <textarea
            value={values.description}
            onChange={(event) => updateValue('description', event.target.value)}
            maxLength={2000}
            rows={3}
          />
        </label>
        <label className="product-active-toggle">
          <input
            type="checkbox"
            checked={values.isActive}
            onChange={(event) => updateValue('isActive', event.target.checked)}
          />
          Active product
        </label>
      </div>
      <div className="product-form-actions">
        <button className="product-button product-button-primary" disabled={saving} type="submit">
          {saving ? 'Saving…' : initialProduct ? 'Save changes' : 'Add product'}
        </button>
        <button className="product-button" disabled={saving} onClick={onCancel} type="button">
          Cancel
        </button>
      </div>
    </form>
  );
}

function formatNpr(price: number): string {
  return `रु ${new Intl.NumberFormat('en-NP', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(price)}`;
}

export default function ProductsPage({ user, business, onBack }: ProductsPageProps) {
  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [pageError, setPageError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const [search, setSearch] = useState('');
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');

  const canCreate = business.role !== 'viewer';
  const canManage = business.role === 'owner' || business.role === 'admin';

  const refreshProducts = useCallback(async () => {
    setLoading(true);
    setPageError('');
    try {
      setProducts(await listProducts(user, business.businessId));
    } catch (error: unknown) {
      setPageError(error instanceof Error ? error.message : 'Unable to load products.');
    } finally {
      setLoading(false);
    }
  }, [business.businessId, user]);

  useEffect(() => {
    let active = true;
    listProducts(user, business.businessId)
      .then((loadedProducts) => {
        if (active) setProducts(loadedProducts);
      })
      .catch((error: unknown) => {
        if (active) {
          setPageError(error instanceof Error ? error.message : 'Unable to load products.');
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [business.businessId, user]);

  const visibleProducts = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    if (!query) return products;
    return products.filter((product) =>
      [product.name, product.sku ?? '', product.category ?? '']
        .some((value) => value.toLocaleLowerCase().includes(query)),
    );
  }, [products, search]);

  const submitProduct = async (input: ProductInput) => {
    setSaving(true);
    setFormError('');
    setPageError('');
    try {
      if (editingProduct) {
        await updateProduct(user, business.businessId, editingProduct.productId, input);
        setSuccessMessage('Product updated.');
      } else {
        await createProduct(user, business.businessId, input);
        setSuccessMessage('Product added.');
      }
      setShowCreateForm(false);
      setEditingProduct(null);
      await refreshProducts();
    } catch (error: unknown) {
      setFormError(error instanceof Error ? error.message : 'Unable to save product.');
    } finally {
      setSaving(false);
    }
  };

  const removeProduct = async (product: Product) => {
    if (!window.confirm(`Delete "${product.name}"? This cannot be undone.`)) return;
    setPageError('');
    setSuccessMessage('');
    try {
      await deleteProduct(user, business.businessId, product.productId);
      setSuccessMessage('Product deleted.');
      await refreshProducts();
    } catch (error: unknown) {
      setPageError(error instanceof Error ? error.message : 'Unable to delete product.');
    }
  };

  const startCreate = () => {
    setSuccessMessage('');
    setFormError('');
    setEditingProduct(null);
    setShowCreateForm(true);
  };

  const startEdit = (product: Product) => {
    setSuccessMessage('');
    setFormError('');
    setShowCreateForm(false);
    setEditingProduct(product);
  };

  return (
    <section className="products-page" aria-labelledby="products-heading">
      <header className="products-header">
        <div>
          <button className="product-back-button" onClick={onBack} type="button">
            ← Businesses
          </button>
          <p className="products-business-name">{business.name}</p>
          <h2 id="products-heading">Products</h2>
          <p className="products-role">Your role: <strong>{business.role}</strong></p>
        </div>
        {canCreate && !showCreateForm && !editingProduct && (
          <button className="product-button product-button-primary" onClick={startCreate} type="button">
            Add product
          </button>
        )}
      </header>

      {successMessage && (
        <div className="product-alert product-alert-success" role="status">
          {successMessage}
        </div>
      )}
      {pageError && (
        <div className="product-alert product-alert-error" role="alert">
          {pageError}
          <button className="product-button" onClick={() => void refreshProducts()} type="button">
            Retry
          </button>
        </div>
      )}

      {(showCreateForm || editingProduct) && (
        <ProductForm
          key={editingProduct?.productId ?? 'new-product'}
          initialProduct={editingProduct ?? undefined}
          saving={saving}
          error={formError}
          onCancel={() => {
            setShowCreateForm(false);
            setEditingProduct(null);
            setFormError('');
          }}
          onSubmit={submitProduct}
        />
      )}

      <div className="products-toolbar">
        <label className="product-search">
          <span>Search products</span>
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Name, SKU, or category"
          />
        </label>
        <span className="product-count">
          {loading ? 'Loading…' : `${visibleProducts.length} of ${products.length} products`}
        </span>
      </div>

      {loading ? (
        <div className="product-state" role="status">Loading products…</div>
      ) : products.length === 0 ? (
        <div className="product-state">
          <h3>No products yet</h3>
          <p>Add your first product to start tracking inventory.</p>
          {canCreate && !showCreateForm && (
            <button className="product-button product-button-primary" onClick={startCreate} type="button">
              Add your first product
            </button>
          )}
        </div>
      ) : visibleProducts.length === 0 ? (
        <div className="product-state">No products match your search.</div>
      ) : (
        <div className="product-table-wrap">
          <table className="product-table">
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col">Category</th>
                <th scope="col">Price</th>
                <th scope="col">In stock</th>
                <th scope="col">Status</th>
                {(canManage) && <th scope="col">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {visibleProducts.map((product) => (
                <tr key={product.productId}>
                  <td>
                    <strong>{product.name}</strong>
                    {product.sku && <span className="product-sku">SKU: {product.sku}</span>}
                  </td>
                  <td>{product.category || '—'}</td>
                  <td>{formatNpr(product.price)}</td>
                  <td>{product.stockQuantity} {product.unit}</td>
                  <td>
                    <span className={`product-status ${product.isActive ? 'is-active' : 'is-inactive'}`}>
                      {product.isActive ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  {canManage && (
                    <td className="product-actions">
                      <button className="product-button" onClick={() => startEdit(product)} type="button">
                        Edit
                      </button>
                      <button
                        className="product-button product-button-danger"
                        onClick={() => void removeProduct(product)}
                        type="button"
                      >
                        Delete
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
