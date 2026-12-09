/**
 * Website adapter (R26). The ERP only talks to the website through this interface, so another storefront can be
 * plugged in later by writing a new adapter. The real one speaks to the website's Supabase over its REST API with the
 * service key from the server's .env (never stored in the database, never sent to browsers).
 */

/** No connection (DNS, timeout, refused…): events wait, attempts are not counted. */
export class OfflineError extends Error {
  readonly offline = true;
}

export interface WebsiteOrderItem {
  sku: string | number | null;
  name: string;
  price: number;
  sale_price: number | null;
  quantity: number;
  variant_id?: string | null;
}

export interface WebsiteOrder {
  order_number: string;
  customer_name: string;
  phone: string;
  governorate: string | null;
  address: string;
  payment_method: string; // 'cod' | 'card' | …
  items: WebsiteOrderItem[];
  total: number;
  discount: number;
  shipping_fee: number;
  coupon_code: string | null;
  status: string;
  created_at: string;
}

export interface StockPush {
  sku: string;
  /** Set for colours; null for a product without colours (updated by SKU). */
  websiteVariantId: string | null;
  stock: number;
}

export interface WebsiteAdapter {
  readonly name: string;
  ping(): Promise<void>;
  pushStock(item: StockPush): Promise<void>;
  pushPrice(sku: string, price: number): Promise<void>;
  /** Orders the shop still has to handle (paid card orders and cash-on-delivery), created since `since`. */
  fetchOrders(since: Date): Promise<WebsiteOrder[]>;
  setOrderStatus(orderNumber: string, status: 'pending' | 'confirmed' | 'delivered' | 'cancelled'): Promise<void>;
}

export class SupabaseAdapter implements WebsiteAdapter {
  readonly name = 'supabase';
  constructor(
    private readonly url: string,
    private readonly key: string,
    private readonly timeoutMs = 15_000,
  ) {}

  private async call<T>(method: string, path: string, body?: unknown, prefer?: string): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.url.replace(/\/$/, '')}/rest/v1/${path}`, {
        method,
        headers: {
          apikey: this.key,
          Authorization: `Bearer ${this.key}`,
          'Content-Type': 'application/json',
          ...(prefer ? { Prefer: prefer } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new OfflineError(`لا يوجد اتصال بالموقع: ${(e as Error).message}`);
    }
    if (res.status >= 500) throw new OfflineError(`الموقع لا يستجيب (${res.status})`);
    const text = await res.text();
    if (!res.ok) throw new Error(`الموقع رفض الطلب (${res.status}): ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : null) as T;
  }

  async ping() {
    await this.call('GET', 'products?select=id&limit=1');
  }

  async pushStock(item: StockPush) {
    const rows = item.websiteVariantId
      ? await this.call<unknown[]>('PATCH', `product_variants?id=eq.${encodeURIComponent(item.websiteVariantId)}`, { stock: item.stock }, 'return=representation')
      : await this.call<unknown[]>('PATCH', `products?sku=eq.${encodeURIComponent(item.sku)}&has_variants=eq.false`, { stock: item.stock }, 'return=representation');
    if (!rows?.length) throw new Error(`الصنف ${item.sku}${item.websiteVariantId ? ' (اللون)' : ''} غير موجود على الموقع`);
  }

  async pushPrice(sku: string, price: number) {
    const rows = await this.call<unknown[]>('PATCH', `products?sku=eq.${encodeURIComponent(sku)}`, { price }, 'return=representation');
    if (!rows?.length) throw new Error(`الصنف ${sku} غير موجود على الموقع`);
  }

  fetchOrders(since: Date) {
    const q = new URLSearchParams({ select: '*', status: 'in.(pending,confirmed)', created_at: `gte.${since.toISOString()}`, order: 'created_at.asc', limit: '500' });
    return this.call<WebsiteOrder[]>('GET', `orders?${q}`);
  }

  async setOrderStatus(orderNumber: string, status: string) {
    const rows = await this.call<unknown[]>('PATCH', `orders?order_number=eq.${encodeURIComponent(orderNumber)}`, { status }, 'return=representation');
    if (!rows?.length) throw new Error(`الأوردر ${orderNumber} غير موجود على الموقع`);
  }
}

/** In-memory website for tests and demos: can be switched off to simulate a lost connection. */
export class FakeWebsite implements WebsiteAdapter {
  readonly name = 'fake';
  online = true;
  failNext: string | null = null;
  /** Every call fails with this message until cleared (a website that keeps rejecting). */
  failWith: string | null = null;
  /** Connection drops after this many more calls (mid-batch outage). */
  goOfflineAfter: number | null = null;
  stock = new Map<string, number>(); // key: websiteVariantId ?? sku
  prices = new Map<string, number>();
  orders: WebsiteOrder[] = [];
  statuses = new Map<string, string>();
  calls = 0;

  private guard() {
    this.calls++;
    if (this.goOfflineAfter !== null) {
      if (this.goOfflineAfter <= 0) {
        this.online = false;
        this.goOfflineAfter = null;
      } else this.goOfflineAfter--;
    }
    if (!this.online) throw new OfflineError('لا يوجد اتصال بالإنترنت');
    if (this.failWith) throw new Error(this.failWith);
    if (this.failNext) {
      const m = this.failNext;
      this.failNext = null;
      throw new Error(m);
    }
  }
  async ping() {
    this.guard();
  }
  async pushStock(i: StockPush) {
    this.guard();
    this.stock.set(i.websiteVariantId ?? i.sku, i.stock);
  }
  async pushPrice(sku: string, price: number) {
    this.guard();
    this.prices.set(sku, price);
  }
  async fetchOrders(since: Date) {
    this.guard();
    return this.orders.filter((o) => ['pending', 'confirmed'].includes(this.statuses.get(o.order_number) ?? o.status) && new Date(o.created_at) >= since);
  }
  async setOrderStatus(n: string, s: string) {
    this.guard();
    this.statuses.set(n, s);
  }
}
