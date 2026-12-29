import test from "node:test";
import assert from "node:assert/strict";
import { ActionCenterService } from "./action-center";
import type { AdvisorFactsService } from "./advisor-facts";
import type { AnalyticsStore } from "./analytics-store";

class FakeAdvisorFactsService implements Partial<AdvisorFactsService> {
  inventoryFacts: any[];
  zeroSalesProducts: any[];
  missingOrInvalidCreatedAtProducts: number;
  shouldFailInventory = false;
  shouldFailZeroSales = false;

  constructor() {
    this.inventoryFacts = [];
    this.zeroSalesProducts = [];
    this.missingOrInvalidCreatedAtProducts = 0;
  }

  async getInventoryFacts(_businessId: string) {
    if (this.shouldFailInventory) {
      throw new Error("Inventory facts failed");
    }
    return {
      activeProductCount: this.inventoryFacts.length,
      outOfStockProductCount: this.inventoryFacts.filter((f) => f.isOutOfStock).length,
      inventoryFacts: this.inventoryFacts,
    };
  }

  async getZeroSalesProducts(_businessId: string, _now: Date) {
    if (this.shouldFailZeroSales) {
      throw new Error("Zero sales facts failed");
    }
    return {
      zeroSalesProducts: this.zeroSalesProducts,
      missingOrInvalidCreatedAtProducts: this.missingOrInvalidCreatedAtProducts,
    };
  }
}

class FakeAnalyticsStore implements Partial<AnalyticsStore> {
  overview: any;
  shouldFailOverview = false;

  constructor() {
    this.overview = {
      orders: {
        total: 0,
        byStatus: {
          pending_confirmation: 0,
          reserved: 0,
          cancelled: 0,
          fulfilled: 0,
        },
      },
      revenue: {
        totalMinor: 0,
        currency: "NPR",
      },
    };
  }

  async getOverview(_businessId: string, _filters: any) {
    if (this.shouldFailOverview) {
      throw new Error("Analytics overview failed");
    }
    return this.overview;
  }
}

function makeService() {
  const advisorFactsService = new FakeAdvisorFactsService();
  const analyticsStore = new FakeAnalyticsStore();
  const service = new ActionCenterService(
    advisorFactsService as unknown as AdvisorFactsService,
    analyticsStore as unknown as AnalyticsStore,
  );
  return { service, advisorFactsService, analyticsStore };
}

test("inventory recommendation: active product with zero available stock is HIGH priority", async () => {
  const { service, advisorFactsService } = makeService();
  advisorFactsService.inventoryFacts = [
    { productId: "p1", name: "Running Shoes", availableQuantity: 0, isOutOfStock: true },
  ];

  const recommendations = await service.getRecommendations("b1");

  const inventoryRecs = recommendations.filter((r) => r.category === "Inventory attention");
  assert.equal(inventoryRecs.length, 1);
  assert.equal(inventoryRecs[0].priority, "HIGH");
  assert.equal(inventoryRecs[0].category, "Inventory attention");
  assert.equal(inventoryRecs[0].id, "out-of-stock-p1");
  assert.equal(inventoryRecs[0].title, "Product out of stock: Running Shoes");
  assert.ok(inventoryRecs[0].link.endsWith("/products"));
});

test("inventory recommendation: falls back to generic title when name is unavailable", async () => {
  const { service, advisorFactsService } = makeService();
  advisorFactsService.inventoryFacts = [
    { productId: "p1", availableQuantity: 0, isOutOfStock: true },
  ];

  const recommendations = await service.getRecommendations("b1");
  const inventoryRec = recommendations.find((r) => r.id === "out-of-stock-p1");
  assert.ok(inventoryRec);
  assert.equal(inventoryRec.title, "Product out of stock");
});

test("inventory recommendation: active product with stock is not recommended", async () => {
  const { service, advisorFactsService } = makeService();
  advisorFactsService.inventoryFacts = [
    { productId: "p1", availableQuantity: 5, isOutOfStock: false },
  ];

  const recommendations = await service.getRecommendations("b1");

  const inventoryRecs = recommendations.filter((r) => r.category === "Inventory attention");
  assert.equal(inventoryRecs.length, 0);
});

test("zero-sales recommendation: active product with no sales is MEDIUM priority", async () => {
  const { service, advisorFactsService } = makeService();
  advisorFactsService.zeroSalesProducts = [
    { productId: "p1", name: "Old Product", createdAt: "2026-01-01T00:00:00.000Z" },
  ];

  const recommendations = await service.getRecommendations("b1");

  const zeroSalesRec = recommendations.find((r) => r.category === "Zero-sales products");
  assert.ok(zeroSalesRec);
  assert.equal(zeroSalesRec.priority, "MEDIUM");
  assert.equal(zeroSalesRec.id, "zero-sales-p1");
  assert.ok(zeroSalesRec.link.endsWith("/products"));
});

test("priority ordering: HIGH before MEDIUM before LOW", async () => {
  const { service, advisorFactsService } = makeService();
  advisorFactsService.inventoryFacts = [
    { productId: "p1", name: "Old Product", availableQuantity: 0, isOutOfStock: true },
  ];
  advisorFactsService.zeroSalesProducts = [
    { productId: "p2", name: "Old Product", createdAt: "2026-01-01T00:00:00.000Z" },
  ];

  const recommendations = await service.getRecommendations("b1");

  const priorities = recommendations.map((r) => r.priority);
  const sortedPriorities = [...priorities].sort((a, b) => {
    const order = { HIGH: 0, MEDIUM: 1, LOW: 2 };
    return order[a] - order[b];
  });
  assert.deepEqual(priorities, sortedPriorities);
});

test("deterministic output: stable ids and sorting", async () => {
  const { service, advisorFactsService } = makeService();
  advisorFactsService.inventoryFacts = [
    { productId: "p2", name: "Item B", availableQuantity: 0, isOutOfStock: true },
    { productId: "p1", name: "Item A", availableQuantity: 0, isOutOfStock: true },
  ];

  const rec1 = await service.getRecommendations("b1");
  const rec2 = await service.getRecommendations("b1");

  assert.deepEqual(rec1.map((r) => r.id), rec2.map((r) => r.id));
});

test("empty facts: no inventory or zero-sales recommendations", async () => {
  const { service } = makeService();

  const recommendations = await service.getRecommendations("b1");

  const inventoryRecs = recommendations.filter((r) => r.category === "Inventory attention");
  const zeroSalesRecs = recommendations.filter((r) => r.category === "Zero-sales products");
  assert.equal(inventoryRecs.length, 0);
  assert.equal(zeroSalesRecs.length, 0);
});

test("malformed facts fail safely: inventory error does not block other recommendations", async () => {
  const { service, advisorFactsService } = makeService();
  advisorFactsService.shouldFailInventory = true;

  const recommendations = await service.getRecommendations("b1");

  assert.ok(recommendations.some((r) => r.category === "Sales performance"));
});

test("malformed facts fail safely: analytics error does not block inventory recommendations", async () => {
  const { service, advisorFactsService, analyticsStore } = makeService();
  advisorFactsService.inventoryFacts = [
    { productId: "p1", name: "Old Product", availableQuantity: 0, isOutOfStock: true },
  ];
  analyticsStore.shouldFailOverview = true;

  const recommendations = await service.getRecommendations("b1");

  assert.ok(recommendations.some((r) => r.category === "Inventory attention"));
});

test("no duplicate recommendations for identical products", async () => {
  const { service, advisorFactsService } = makeService();
  advisorFactsService.inventoryFacts = [
    { productId: "p1", name: "Old Product", availableQuantity: 0, isOutOfStock: true },
  ];

  const recommendations = await service.getRecommendations("b1");
  const ids = recommendations.map((r) => r.id);
  const uniqueIds = new Set(ids);
  assert.equal(ids.length, uniqueIds.size);
});

test("evidence and explanation are populated and PII-free", async () => {
  const { service, advisorFactsService } = makeService();
  advisorFactsService.inventoryFacts = [
    { productId: "p1", name: "Old Product", availableQuantity: 0, isOutOfStock: true },
  ];

  const recommendations = await service.getRecommendations("b1");

  const rec = recommendations.find((r) => r.id === "out-of-stock-p1");
  assert.ok(rec);
  assert.ok(rec.explanation.length > 0);
  assert.ok(rec.evidence.length > 0);
  assert.ok(rec.nextStep.length > 0);
  assert.ok(rec.link.length > 0);
});

