/**
 * Calvin Klein and Tommy Hilfiger TURKEY (tr.calvinklein.com, tr.tommy.com —
 * PVH's Turkish partner runs both on the same ASP.NET storefront), 2026-10-12.
 *
 * LISTING. Both sites search through PersonaClick, keyed by a public shop id in
 * the home page (`personaclick("init", "<id>")`):
 *
 *   https://api.personaclick.com/search?shop_id=<id>&type=full_search
 *     &search_query=<brand word>&limit=200&page=N
 *
 * The brand word matches the brand field, so it returns the whole in-stock
 * catalogue (CK 1,567 rows / 8 pages, Tommy 1,977 / 10 on 2026-10-12). Rows are
 * one COLOUR each (`id` = model + colour code, `group_id` = model) with the
 * public price and, when marked down, `oldprice` = the strikethrough the site
 * shows. Member-only prices ("Üyelere Özel İndirim") never appear here: those
 * rows carry no `oldprice` and the PDP shows them at full price to a guest.
 * Both answer a GitHub runner with 200 (probe run 38235646734). No proxy.
 *
 * SIZES. `fashion_original_sizes` lists only the sizes in stock, so it cannot
 * say which size sold out (and a restock alert needs exactly that). The PDP
 * HTML has every size with `data-stock` — the PDPs also answer runners — so a
 * rotating shuffled subset gets full per-size stock each run.
 *
 * Since 2026-10-20 every other row carries the feed's in-stock sizes too
 * (labels prefixed "e" — "eXL", "e14 Yaş" — which is stripped), stored with
 * `sizesInStockOnly`: the upsert keeps the sizes an earlier PDP read found
 * that are now missing, as out_of_stock (sizes.ts). Rows the PDP pass had not
 * reached yet used to have no sizes at all, which hides them from the app's
 * size filter.
 */
import { cleanGallery, type ProductRecord, type SizeVariant, type ProductVariants } from "../types";
import { getJson, getText } from "../http";
import { toMinor } from "../normalize";
import { sortSizes } from "../sizes";

export type PvhTrBrand = "calvinklein" | "tommyhilfiger";

interface Shop {
  site: string;
  shopId: string;
  query: string;
  /**
   * Listing pages whose tiles carry the price the shop shows today. Set where
   * the PersonaClick feed lags the site: on 2026-12-23 Tommy moved its sale
   * from 40%/30% to 50%/40% and the feed still said 40%/30% for every sampled
   * row (quality bad: 5/5 "ours 3.719,40, shop 3.099,50"). The three
   * "yeni gelenler" listings hold the whole catalogue (1,028 + 1,268 + 284) and
   * take `?ps=500`.
   */
  listings?: string[];
}

export const PVH_TR: Record<PvhTrBrand, Shop> = {
  calvinklein: { site: "https://tr.calvinklein.com", shopId: "b287fbbb905f71c26d35797140e15c", query: "calvin" },
  tommyhilfiger: {
    site: "https://tr.tommy.com",
    shopId: "664f5176dd5e00d440b1054e7903b4",
    query: "tommy",
    listings: ["/kadin-yeni-gelenler", "/erkek-yeni-gelenler", "/cocuk-yeni-gelenler"],
  },
};

const PAGE_SIZE = 200;
const MAX_PAGES = Number(process.env.PVHTR_MAX_PAGES ?? 12);
const CAP = Number(process.env.PVHTR_MAX_PRODUCTS ?? 1500);
const DETAIL_LIMIT = Number(process.env.PVHTR_DETAIL_LIMIT ?? 40);
const CONCURRENCY = 3;
const LISTING_PS = 500;
const LISTING_MAX_PAGES = 6;
const PRICE_PDP_LIMIT = Number(process.env.PVHTR_PRICE_PDP_LIMIT ?? 400);
const PRICE_PDP_BUDGET_MS = Number(process.env.PVHTR_PRICE_PDP_BUDGET_MS ?? 90_000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const searchUrl = (brand: PvhTrBrand, page: number): string => {
  const s = PVH_TR[brand];
  return `https://api.personaclick.com/search?shop_id=${s.shopId}&type=full_search&search_query=${s.query}&limit=${PAGE_SIZE}&page=${page}`;
};

const fold = (s: string) =>
  s.replace(/[İI]/g, "i").replace(/ı/g, "i").replace(/[Çç]/g, "c").replace(/[Şş]/g, "s").replace(/[Ğğ]/g, "g").replace(/[Öö]/g, "o").replace(/[Üü]/g, "u").toLowerCase();

const param = (p: any, key: string): string | null => {
  const v = (p?.params ?? []).find((x: any) => x?.key === key)?.values?.[0];
  return typeof v === "string" && v.trim() ? v.trim() : null;
};

/** The section from the name's prefix ("Kız Çocuk …", "Bebek …", "Kadın …"); the feed's flag as a fallback. */
export function genderOf(p: any): ProductRecord["gender"] {
  const name = fold(String(p?.name ?? ""));
  if (/^(bebek|cocuk|kiz cocuk|erkek cocuk|unisex cocuk|genc)\b|\bcocuk\b/.test(name) || p?.fashion_feature === "child") return "cocuk";
  if (/^kadin\b/.test(name)) return "kadin";
  if (/^erkek\b/.test(name)) return "erkek";
  return p?.fashion_gender === "f" ? "kadin" : p?.fashion_gender === "m" ? "erkek" : null;
}

/** The feed's in-stock sizes ("eXL" → "XL"); none for a lone one-size label. Pure. */
export function feedSizes(p: any): SizeVariant[] {
  const out: SizeVariant[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(p?.fashion_original_sizes) ? p.fashion_original_sizes : []) {
    const label = String(raw).trim().replace(/^e(?=[A-Z0-9])/, "");
    if (!label || seen.has(label)) continue;
    seen.add(label);
    out.push({ label, availability: "in_stock" });
  }
  if (out.length === 1 && /^(os|standart|std|tek ebat|tek beden)$/i.test(out[0].label)) return [];
  return sortSizes(out); // the feed's order is arbitrary ("L, M, XL, S")
}

/** Map one PersonaClick row. Pure; `null` for rows without a usable price, id or own url. */
export function mapPvhTr(brand: PvhTrBrand, p: any): ProductRecord | null {
  const { site } = PVH_TR[brand];
  const price = Number(p?.price_full ?? p?.price);
  const old = Number(p?.oldprice_full ?? p?.oldprice);
  if (!p?.id || !p?.name || typeof p?.url !== "string" || !Number.isFinite(price) || price <= 0) return null;
  const url = p.url.split("?")[0];
  if (!url.startsWith(`${site}/`)) return null;
  const img = typeof p.image_url === "string" ? p.image_url : p.image_url_resized?.original ?? null;
  const colour = param(p, "color");
  const sizes = feedSizes(p);
  return {
    brand,
    country: "TR",
    externalId: String(p.id),
    name: String(p.name).trim(),
    url,
    imageUrl: img,
    images: cleanGallery([], img),
    price: toMinor(price),
    listPrice: Number.isFinite(old) && old - price > 0.005 ? toMinor(old) : null,
    currency: "TRY",
    // The search only returns sellable rows; the PDP pass refines this.
    inStock: true,
    category: param(p, "kategori"),
    gender: genderOf(p),
    variants: sizes.length ? { colors: colour ? [colour] : [], sizes } : null,
    sizesInStockOnly: sizes.length ? true : undefined,
    groupKey: p.group_id ? `${brand}:${p.group_id}` : null,
    colorName: colour,
  };
}

const decode = (s: string) =>
  s.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();

/** Every size on a PDP with its stock: `<a … data-stock="0" … data-js="size-item">2XL</a>`. Pure. */
export function pdpSizes(html: string): SizeVariant[] {
  const out: SizeVariant[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(/<a\b([^>]*\bdata-js="size-item"[^>]*)>([\s\S]*?)<\/a>/g)) {
    const stock = Number(/\bdata-stock="(\d+)"/.exec(m[1])?.[1] ?? NaN);
    const label = decode(m[2]) || (/\btitle="([^"]*)"/.exec(m[1])?.[1] ?? "").trim();
    if (!label || !Number.isFinite(stock) || seen.has(label)) continue;
    seen.add(label);
    out.push({ label, availability: stock > 2 ? "in_stock" : stock > 0 ? "low_on_stock" : "out_of_stock" });
  }
  // A lone one-size label is a bag or a cap, not a size anyone waits for.
  if (out.length === 1 && /^(os|standart|std|tek ebat|tek beden)$/i.test(out[0].label)) return [];
  return out;
}

const trMoney = (s: string): number | null => {
  const n = Number(s.replace(/<[^>]+>/g, "").replace(/[^\d.,]/g, "").replace(/\./g, "").replace(",", "."));
  return Number.isFinite(n) && n > 0 ? toMinor(n) : null;
};

export interface ShopPrice {
  price: number;
  listPrice: number | null;
}

/**
 * The price block the shop renders, on a tile or a PDP:
 * `<div class="p-price"><span class="new-price">3.099,50 TL</span><span class="old-price">6.199,00 TL</span></div>`
 * (the PDP wraps the number in `<span class="productp">`), or `one-price` for
 * a full-price item. Pure; `null` without a readable price.
 */
export function shopPrice(block: string): ShopPrice | null {
  const span = (cls: string) => {
    const m = new RegExp(`<span class="${cls}">([\\s\\S]*?)TL`).exec(block);
    return m ? trMoney(m[1]) : null;
  };
  const now = span("new-price") ?? span("one-price");
  if (now == null) return null;
  const old = span("old-price");
  return { price: now, listPrice: old != null && old > now ? old : null };
}

/** Every tile on a listing page: product path ("/kadin-…_200565") -> shown price. Pure. */
export function tilePrices(html: string): Map<string, ShopPrice> {
  const out = new Map<string, ShopPrice>();
  for (const seg of html.split('data-js="p-item"').slice(1)) {
    const path = /href="(\/[^"?#]+_\d+)"/.exec(seg)?.[1];
    const block = /<div class="p-price">([\s\S]*?)<\/div>/.exec(seg)?.[1];
    const p = block ? shopPrice(block) : null;
    if (path && p && !out.has(path)) out.set(path, p);
  }
  return out;
}

/** The PDP's own price block. Pure. */
export const pdpPrice = (html: string): ShopPrice | null => {
  const block = /<div class="p-price">([\s\S]*?)<\/div>/.exec(html)?.[1];
  return block ? shopPrice(block) : null;
};

const tileCount = (html: string) => html.split('data-js="p-item"').length - 1;

/** Today's shown prices from the shop's listings; empty when every page fails (feed prices stand). */
async function listingPrices(shop: Shop): Promise<Map<string, ShopPrice>> {
  const all = new Map<string, ShopPrice>();
  await Promise.all(
    (shop.listings ?? []).map(async (path) => {
      for (let page = 1; page <= LISTING_MAX_PAGES; page++) {
        const html = await getText(`${shop.site}${path}?ps=${LISTING_PS}&p=${page}`, { timeoutMs: 60_000, retries: 1 }).catch(() => null);
        if (!html) return;
        for (const [k, v] of tilePrices(html)) if (!all.has(k)) all.set(k, v);
        // Past the last page the site answers the last page again, so a short page ends it.
        if (tileCount(html) < LISTING_PS) return;
      }
    }),
  );
  return all;
}

const applyPrice = (r: ProductRecord, p: ShopPrice) => {
  r.price = p.price;
  r.listPrice = p.listPrice;
};

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

export async function listPvhTr(brand: PvhTrBrand): Promise<ProductRecord[]> {
  const shop = PVH_TR[brand];
  const byId = new Map<string, ProductRecord>();
  let rowsSeen = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    if (page > 1) await sleep(500);
    const d = await getJson<any>(searchUrl(brand, page), { retries: 2 }).catch((e) => {
      if (page === 1) throw new Error(`${brand}/TR: PersonaClick search refused (${e?.message ?? e})`);
      return null;
    });
    const rows: any[] = Array.isArray(d?.products) ? d.products : [];
    rowsSeen += rows.length;
    for (const p of rows) {
      const r = mapPvhTr(brand, p);
      if (r && !byId.has(r.externalId)) byId.set(r.externalId, r);
    }
    if (rows.length < PAGE_SIZE) break;
  }
  if (rowsSeen === 0) throw new Error(`${brand}/TR: PersonaClick search returned no products`);

  // Where the feed lags the site, the price the shop shows wins (listing tile, else the PDP).
  const pdpDone = new Set<ProductRecord>();
  if (shop.listings?.length) {
    const shown = await listingPrices(shop);
    if (shown.size) {
      const unseen: ProductRecord[] = [];
      for (const r of byId.values()) {
        const p = shown.get(r.url.slice(shop.site.length));
        if (p) applyPrice(r, p);
        else if (r.listPrice != null) unseen.push(r);
      }
      const started = Date.now();
      await pool(unseen.slice(0, PRICE_PDP_LIMIT), 5, async (r) => {
        if (Date.now() - started > PRICE_PDP_BUDGET_MS) return;
        const html = await getText(r.url, { timeoutMs: 20_000 }).catch(() => null);
        const p = html ? pdpPrice(html) : null;
        if (!html || !p) return;
        applyPrice(r, p);
        pdpDone.add(r);
        const sizes = pdpSizes(html);
        if (sizes.length) {
          r.variants = { colors: r.colorName ? [r.colorName] : [], sizes };
          r.sizesInStockOnly = undefined;
          r.inStock = sizes.some((s) => s.availability !== "out_of_stock");
        }
      });
    } else {
      console.warn(`${brand}/TR: listing pages unreadable; feed prices stand`);
    }
  }
  const records = [...byId.values()].filter((r) => r.listPrice != null).slice(0, CAP);

  // Full per-size stock for a rotating shuffled subset (the feed only lists sizes in stock).
  const pick = records.filter((r) => !pdpDone.has(r));
  for (let j = pick.length - 1; j > 0; j--) {
    const k = Math.floor(Math.random() * (j + 1));
    [pick[j], pick[k]] = [pick[k], pick[j]];
  }
  await pool(pick.slice(0, DETAIL_LIMIT), CONCURRENCY, async (r) => {
    const html = await getText(r.url, { timeoutMs: 20_000 }).catch(() => null);
    if (!html) return;
    const sizes = pdpSizes(html);
    if (!sizes.length) return;
    const variants: ProductVariants = { colors: r.colorName ? [r.colorName] : [], sizes };
    r.variants = variants;
    r.sizesInStockOnly = undefined; // the PDP lists every size
    r.inStock = sizes.some((s) => s.availability !== "out_of_stock");
  });

  return [...records.filter((r) => r.inStock), ...records.filter((r) => !r.inStock)];
}
