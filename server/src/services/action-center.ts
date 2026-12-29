import type { AdvisorFactsService } from './advisor-facts';
import type { AnalyticsStore } from './analytics-store';

export interface ActionRecommendation {
  id: string;
  priority: 'HIGH' | 'MEDIUM' | 'LOW';
  category: string;
  title: string;
  explanation: string;
  evidence: string;
  nextStep: string;
  link: string;
}

export class ActionCenterService {
  constructor(
    private readonly advisorFactsService: AdvisorFactsService,
    private readonly analyticsStore: AnalyticsStore,
  ) {}

  async getRecommendations(
    businessId: string,
    now: Date = new Date(),
  ): Promise<ActionRecommendation[]> {
    const recommendations: ActionRecommendation[] = [];

    // HIGH — Inventory attention: out-of-stock active products.
    try {
      const inventory = await this.advisorFactsService.getInventoryFacts(businessId);
      for (const fact of inventory.inventoryFacts) {
        if (fact.isOutOfStock) {
          recommendations.push({
            id: `out-of-stock-${fact.productId}`,
            priority: 'HIGH',
            category: 'Inventory attention',
            title: fact.name?.trim()
              ? `Product out of stock: ${fact.name.trim()}`
              : 'Product out of stock',
            explanation:
              'This active product currently has zero available stock, which may lead to missed customer sales.',
            evidence: 'Available stock is 0 (stock quantity matches reserved quantity).',
            nextStep: 'Update stock quantity or restock items.',
            link: '/products',
          });
        }
      }
    } catch (error) {
      console.error(
        '[ActionCenter] Failed to load inventory facts for recommendations',
        error,
      );
    }

    // MEDIUM — Zero-sales products over the 90-day Kathmandu reporting window.
    try {
      const zeroSales = await this.advisorFactsService.getZeroSalesProducts(
        businessId,
        now,
      );
      for (const product of zeroSales.zeroSalesProducts) {
        recommendations.push({
          id: `zero-sales-${product.productId}`,
          priority: 'MEDIUM',
          category: 'Zero-sales products',
          title: `No sales in 90 days: ${product.name}`,
          explanation:
            'This active product has had zero fulfilled sales during the 90-day Kathmandu reporting window.',
          evidence: 'Fulfilled quantity is 0 over the past 90 days.',
          nextStep:
            'Review pricing, product description, or promotional visibility.',
          link: '/products',
        });
      }
    } catch (error) {
      console.error(
        '[ActionCenter] Failed to load zero-sales facts for recommendations',
        error,
      );
    }

    // LOW — Sales performance summary based on verified analytics overview.
    try {
      const overview = await this.analyticsStore.getOverview(businessId, {});
      if (overview.orders.total > 0) {
        recommendations.push({
          id: 'sales-performance-summary',
          priority: 'LOW',
          category: 'Sales performance',
          title: 'Review overall sales performance',
          explanation:
            'Your business has recorded order activity and fulfilled revenue over time.',
          evidence: `Total fulfilled orders: ${overview.orders.byStatus.fulfilled}. Total revenue: रू ${(overview.revenue.totalMinor / 100).toFixed(2)} NPR.`,
          nextStep: 'Inspect detailed analytics and growth opportunities.',
          link: '/orders',
        });
      } else {
        recommendations.push({
          id: 'sales-performance-empty',
          priority: 'LOW',
          category: 'Sales performance',
          title: 'Awaiting initial order activity',
          explanation:
            'No orders have been recorded yet. Once orders are fulfilled, performance insights will appear here.',
          evidence: 'Total orders: 0',
          nextStep: 'Create your first customer quote or order.',
          link: '/orders',
        });
      }
    } catch (error) {
      console.error(
        '[ActionCenter] Failed to load analytics overview for recommendations',
        error,
      );
    }

    // Deterministic ordering: HIGH -> MEDIUM -> LOW, then by stable id.
    const priorityOrder = { HIGH: 0, MEDIUM: 1, LOW: 2 };
    return recommendations.sort((a, b) => {
      const pDiff = priorityOrder[a.priority] - priorityOrder[b.priority];
      if (pDiff !== 0) return pDiff;
      return a.id.localeCompare(b.id);
    });
  }
}

