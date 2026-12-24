import { Injectable } from '@nestjs/common';
import { env } from '../config/env';
import { FakeWebsite, SupabaseAdapter, type WebsiteAdapter } from './website.adapter';

/** The one connection to the website, shared by the sync cycle and the till (vouchers). null = not set up on this server. */
@Injectable()
export class WebsiteLink {
  adapter: WebsiteAdapter | null;
  /** The same website with a short wait: a customer is standing at the till. */
  quick: WebsiteAdapter | null;

  constructor() {
    const e = env();
    if (e.WEBSITE_ADAPTER === 'fake' && e.NODE_ENV !== 'production') this.adapter = this.quick = new FakeWebsite();
    else if (e.WEBSITE_SUPABASE_URL && e.WEBSITE_SUPABASE_SERVICE_ROLE_KEY) {
      this.adapter = new SupabaseAdapter(e.WEBSITE_SUPABASE_URL, e.WEBSITE_SUPABASE_SERVICE_ROLE_KEY);
      this.quick = new SupabaseAdapter(e.WEBSITE_SUPABASE_URL, e.WEBSITE_SUPABASE_SERVICE_ROLE_KEY, 6_000);
    } else this.adapter = this.quick = null;
  }

  /** Tests and demos plug in a fake website. */
  set(adapter: WebsiteAdapter | null) {
    this.adapter = this.quick = adapter;
  }
}
