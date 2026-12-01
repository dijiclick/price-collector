/**
 * Nişantaşı Shoes by url (`nisantasishoes.com/products/<handle>`, also under a
 * `/collections/<c>/products/<handle>` path). Shopify's `/products/<handle>.js`
 * answers in MINOR units (kuruş) with per-variant `available` and the product's
 * tags; the id is Shopify's product id, as the collector's
 * (packages/collector/src/brands/nisantasishoes.ts).
 *
 * The shop never sets a compare-at price. Its reductions are BASKET discounts
 * the theme prints under the shelf price ("Sepette %20 İndirim" + the basket
 * price), driven by product tags — measured on 37 product pages across every
 * tag group (2026-10-23):
 *   - `indirimNN`  → NN % off (5, 10, 20, 25, 30, 40, 50 seen),
 *   - else `KIŞK` (the winter season) → 5 % off,
 *   - else (summer `YAZK` / untagged) → no reduction.
 * 2026-11-01: the winter season went from 5 % to 15 % (re-measured on 30
 * pages). `indirim5` on a KIŞK product now shows the season's 15 %, not 5 %:
 * the theme takes the larger of the two. Other tags (10–50) still win.
 * 2026-11-05: the winter season is 20 % (re-measured on 23 pages: plain KIŞK
 * and indirim5 + KIŞK both show "Sepette %20"; indirim20–50 unchanged).
 * 2026-11-11: the winter season is 30 % (re-measured on 40 pages across every
 * tag group: plain KIŞK and indirim5 + KIŞK show "Sepette %30"; indirim20 +
 * KIŞK still shows %20, indirim10–50 elsewhere unchanged).
 * 2026-11-14: the winter season is 10 % (re-measured on 43 pages: plain KIŞK
 * and indirim5 + KIŞK show "Sepette %10"; indirim10–50 unchanged). The theme
 * only knows the tags 5/10/20/25/30/40/50: `indirim35` + KIŞK (Herbert, 3,980
 * → 3,582.00) shows the season's %10, so an unknown NN is ignored.
 * 2026-11-22: the winter season is 30 % again (re-measured on 24 pages: plain
 * KIŞK shows "Sepette %30"; indirim20 + KIŞK still %20, indirim30–50 unchanged).
 * The season rate has moved five times in three weeks, so the collector now
 * reads it off one plain-KIŞK product page each run (`seasonPercentFromHtml`)
 * and this constant is only the fallback.
 * 2026-12-01: the winter season ENDED. Plain KIŞK pages (Sirius, Milda, Golal)
 * print only the shelf price — no "Sepette" label, no ugur-discount block —
 * while indirim20/40/50 pages still show their label. The collector used to
 * read "no label" as "use the 30 % fallback", so ~156 full-price winter rows
 * per page carried an invented 30 % basket price (quality: 3/5 sampled prices
 * differ, ours 2,344.93 vs the shop's 3,349.90). A product page that loads but
 * has no label now means 0 %, and this fallback (used only when no page
 * answers, and by pasted-link lookups) is 0 so it can never invent a discount.
 * The basket price is the shelf price × (100 − NN) / 100, rounded half-up to
 * the kuruş (1.469,90 at 25 % → 1.102,43). As with DeFacto / LCW / Altınbaş,
 * the basket price is stored as the price and the shelf price as the list price.
 */
import type { LiveProduct } from "../live-lookup";
import { UA } from "../live-http";
import { mapShopifyJs } from "./shopify";
import type { ShopifySite } from "./shopify-sites";

const SITE = "https://www.nisantasishoes.com";
const STORE: ShopifySite = { brand: "nisantasishoes", sites: { TR: SITE }, defaultGender: "kadin" };

/** The basket discount (whole percent) the theme shows for these tags, or 0. Pure. */
export const WINTER_PERCENT = 0;
/** The `indirimNN` values the theme renders; any other NN is ignored by the shop. */
const THEME_PERCENTS = new Set([5, 10, 20, 25, 30, 40, 50]);

export function basketPercent(tags: unknown, winterPercent: number = WINTER_PERCENT): number {
  const list: string[] = Array.isArray(tags) ? tags.map(String) : typeof tags === "string" ? tags.split(",") : [];
  const winter = list.some((t) => t.trim() === "KIŞK");
  for (const t of list) {
    const m = t.trim().match(/^indirim(\d{1,2})$/i);
    if (m && THEME_PERCENTS.has(Number(m[1]))) {
      const pct = Number(m[1]);
      // Measured: indirim5 + KIŞK → the season's rate, indirim10 + KIŞK → 10 %.
      return winter && pct < 10 ? Math.max(pct, winterPercent) : pct;
    }
  }
  return winter ? winterPercent : 0;
}

/**
 * The basket percent a product page prints ("Sepette %30 İndirim"), or null.
 * Read off a plain-KIŞK page it is the season's rate. Pure.
 */
export function seasonPercentFromHtml(html: string): number | null {
  const m = html.match(/Sepette\s*%\s*(\d{1,2})\s*İndirim/i);
  const n = m ? Number(m[1]) : NaN;
  return n >= 1 && n <= 70 ? n : null;
}

/**
 * The season's rate from a fetched product page: its label's percent; 0 when
 * the page is a real product page with no label (the season is off); null when
 * the page did not load (blocked, empty) and the caller should fall back. Pure.
 */
export function seasonPercentFromPage(html: string): number | null {
  const pct = seasonPercentFromHtml(html);
  if (pct != null) return pct;
  return /<meta property="og:type" content="product"/i.test(html) && /<sale-price\b/i.test(html) ? 0 : null;
}

/** Shelf price (kuruş) → basket price (kuruş), half-up like the shop's own label. Pure. */
export const basketPrice = (shelf: number, pct: number): number => Math.round((shelf * (100 - pct)) / 100);

export function nisantasiHandleFromUrl(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (!/(^|\.)nisantasishoes\.com$/.test(u.hostname.toLowerCase())) return null;
  const h = u.pathname.match(/\/products\/([^/?#]+?)(?:\.js|\.json)?\/?$/)?.[1];
  return h ? decodeURIComponent(h) : null;
}

/** Map a `/products/<handle>.js` body. Pure. */
export function mapNisantasiJs(p: any): LiveProduct | null {
  const r = mapShopifyJs(STORE, "TR", SITE, p);
  if (!r) return null;
  const pct = basketPercent(p?.tags);
  const shelf = r.price;
  return {
    ...r,
    price: pct ? basketPrice(shelf, pct) : shelf,
    listPrice: pct ? r.listPrice ?? shelf : r.listPrice,
    category: r.category ? r.category.replace(/_/g, " ") : null,
    // Women's shoes and bags only; every title says "Kadın".
    gender: "kadin",
  };
}

export async function nisantasishoesUrl(url: string): Promise<LiveProduct | null> {
  const handle = nisantasiHandleFromUrl(url);
  if (!handle) return null;
  // Plain fetch, no proxy (Turkey rule): the shop answers GitHub/Vercel (US) IPs directly in TRY.
  try {
    const r = await fetch(`${SITE}/products/${encodeURIComponent(handle)}.js`, {
      headers: { Accept: "application/json", "User-Agent": UA, cookie: "localization=TR" },
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    });
    if (!r.ok) return null;
    return mapNisantasiJs(await r.json());
  } catch {
    return null;
  }
}
