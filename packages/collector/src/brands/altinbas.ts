/**
 * Altınbaş (www.altinbas.com, Turkish gold/diamond jeweller; a custom PHP
 * storefront).
 *
 * 2026-12-04: `listProducts` reads the server-rendered sale listing — see
 * `parseAltinbasTiles` below. PrimeWidgets went dark on 2026-11-29; the notes
 * and helpers for it (mapAltinbas, altinbasBody) are kept for the day it
 * returns, and describe the route as it was:
 *
 * Through its PrimeWidgets search API (2026-10-18).
 *
 * The site itself answers GitHub's runners, but its listing is ~0.9 MB of HTML
 * per 32 tiles. Its on-site search is PrimeWidgets (client id `altinbas`, from
 * cdn.primewidgets.com/customers/altinbas/init.js) — the same plain JSON POST
 * as Sneaks Up:
 *
 *   POST https://api.tr.primewidgets.com/products/searchv5/altinbas
 *   {"status":"ACTIVE","search":"a","paging":{"index":N,"size":100},
 *    "filter":{"orderBy":"DESC","sortBy":"discount.rate"},"groupBy":"item_group_id",…}
 *
 * `paging.index` is 1-based (0 answers page 1 again); `size` is capped at 100.
 * An empty query returns nothing; "a" finds every group (it matches the brand
 * name "Altınbaş" on every row): walked in full, "e" (6,786 groups) and "o"
 * (579) found nothing "a" had not.
 *
 * FULL CATALOGUE (2026-10-19): two passes, ~103 requests, ~90 s here.
 *   1. The reduced head, discount-sorted, as before (~11 requests, ~960
 *      deals). The sort also picks which variant stands for a `groupBy`
 *      group: discount-sorted it is the most-reduced one, price-sorted the
 *      cheapest (386 of 963 deal groups showed a different, smaller-carat
 *      variant that way), so deals come from this pass, unchanged.
 *   2. All of "a", price-sorted — 9,046 groups in 92 requests; groups the head
 *      already holds are skipped, the rest are full-price rows. The sort
 *      matters for deep paging: unsorted (relevance) and `code`-sorted pages
 *      repeat and skip rows (8,779 and 8,803 distinct of 9,046), the discount
 *      sort ties on every unreduced row, `price` ASC returned all 9,046 once.
 * A page that fails after its retries fails the run: a partial walk would let
 * the delist sweep mark the rest sold out.
 * Answers a runner with 200 (probe run 39124363303).
 *
 * Prices: `price` is what a shopper pays, `oldPrice` the crossed-out one.
 * Rows with `isBasketPrice: true` (434 of 957) are "Sepette İndirim" — an
 * automatic basket price with no code or minimum, printed on the tile as the
 * old/new pair — so `price` there is the basket price, the same rule as
 * DeFacto/LCW/Boyner's inBasketWithDiscount. The product page sometimes prints
 * an even higher strike price on top (AKLBR0132: 17.870 → 13.400 → basket
 * 11.390); PrimeWidgets' smaller 13.400 → 11.390 is the one kept.
 *
 * Stock: only ACTIVE rows are searchable, so every row is in stock. Ring sizes
 * exist on the product page without per-size stock, so `variants` is null.
 */
import { cleanGallery, type ProductRecord } from "../types";
import { getJson, getText } from "../http";
import { toMinor } from "../normalize";
import type { CountryCode } from "../../../../lib/countries";

export const SITE = "https://www.altinbas.com";
export const ENDPOINT = "https://api.tr.primewidgets.com/products/searchv5/altinbas";
const PAGE_SIZE = 100;
const QUERY = "a";
/** 92 pages today; room for the catalogue to grow by half. */
const MAX_PAGES = Number(process.env.ALTINBAS_MAX_PAGES ?? 140);
const CAP = Number(process.env.ALTINBAS_MAX_PRODUCTS ?? 14_000);
/** A stable order for deep paging (see header). */
export const SORT = { orderBy: "ASC", sortBy: "price" };
/** The deal order: most-reduced first, and the most-reduced variant stands for its group. */
export const DEAL_SORT = { orderBy: "DESC", sortBy: "discount.rate" };
const PAUSE_MS = Number(process.env.ALTINBAS_PAUSE_MS ?? 600);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const brand = "altinbas";

export function altinbasBody(search: string, page: number, size = PAGE_SIZE, sort: Record<string, string> | null = SORT): string {
  return JSON.stringify({
    status: "ACTIVE",
    search,
    price: {},
    paging: { index: page, size },
    filter: sort ?? {},
    attributes: [],
    groupBy: "item_group_id",
  });
}

const attr = (p: any, name: string): string | null => {
  const a = (p?.attributes ?? []).find((x: any) => x?.name === name);
  const v = a?.values?.[0] ?? a?.value;
  return typeof v === "string" && v.trim() ? v.trim() : null;
};

const title = (s: string) => s.toLocaleLowerCase("tr").replace(/(^|[\s-])\S/g, (c) => c.toLocaleUpperCase("tr"));

export function altinbasGender(g: string | null, cats: string[] = []): ProductRecord["gender"] {
  const s = [g ?? "", ...cats].join(" | ").toLocaleLowerCase("tr");
  if (/çocuk|bebek/.test(s)) return "cocuk";
  if (/kadın|bayan/.test(s)) return "kadin";
  if (/erkek|\bbay\b/.test(s)) return "erkek";
  return null;
}

/**
 * The most specific category: the leaf of the last path ("KOLYE > Pırlanta
 * Kolyeler" → "Pırlanta Kolyeler"), so a group like "ERKEK" or "KOLEKSİYONLAR"
 * never stands in for the product type.
 */
export function altinbasCategory(cats: any[] | null | undefined): string | null {
  const names = (cats ?? []).map((c) => String(c?.name ?? "").trim()).filter(Boolean);
  const leaf = names.length ? names[names.length - 1].split(">").pop()!.trim() : "";
  return leaf ? title(leaf) : null;
}

/** Map one PrimeWidgets row. Pure. */
export function mapAltinbas(p: any): ProductRecord | null {
  const price = Number(p?.price);
  const old = Number(p?.oldPrice);
  const id = p?.itemGroupId ?? p?.code;
  if (!id || !p?.name || typeof p?.url !== "string" || !p.url.startsWith(SITE) || !Number.isFinite(price) || price <= 0) return null;
  const imgs: string[] = (p.images ?? []).filter((u: unknown) => typeof u === "string");
  const cats = (p.categories ?? []).map((c: any) => String(c?.name ?? ""));
  return {
    brand,
    country: "TR",
    externalId: String(id),
    name: String(p.name).trim(),
    url: p.url.split("?")[0],
    imageUrl: imgs[0] ?? null,
    images: cleanGallery(imgs, imgs[0] ?? null),
    price: toMinor(price),
    // A strike price under a tenth of the price is a data error, not a deal.
    listPrice: Number.isFinite(old) && old > price && price >= old * 0.1 ? toMinor(old) : null,
    currency: "TRY",
    inStock: p.status !== "PASSIVE",
    category: altinbasCategory(p.categories),
    gender: altinbasGender(attr(p, "gender"), cats),
    variants: null,
    colorName: null,
  };
}

async function search(page: number, sort: Record<string, string>): Promise<{ rows: any[]; totalPages: number }> {
  const d = await getJson<any>(ENDPOINT, {
    method: "POST",
    body: altinbasBody(QUERY, page, PAGE_SIZE, sort),
    headers: { "Content-Type": "application/json", Origin: SITE, Referer: `${SITE}/` },
    retries: 2,
  }).catch(() => null);
  const res = d?.results?.products;
  // Any failed page fails the run: a partial walk would let the delist sweep mark the rest sold out.
  if (!res) throw new Error(`altinbas: PrimeWidgets search refused page ${page} (${sort.sortBy})`);
  return { rows: res.data ?? [], totalPages: Number(res.totalPages ?? 0) };
}

/**
 * SINCE 2026-11-29: the PrimeWidgets index is empty (every query answers
 * success with 0 items, init.js is a blank file) and the site's own AJAX grid
 * (`/ajax_urun_listesi_p.php`) answers 410, so 25 runs collected nothing.
 * The sale listing page itself still renders server-side, 32 tiles a page
 * (`/indirimli-urunler?page=N`, ~35 pages, ~1,100 items, ~0.9 MB each).
 *
 * Each tile carries the code in its `data-googletag` (the same code
 * PrimeWidgets used as the group id, so stored rows keep their id), and the
 * shopper's prices in `extra-boxes`: `old-price` struck, `new-price` paid —
 * for "Sepette İndirim" tiles that is the automatic basket price (13.400 →
 * 11.390), for red/blue "İndirim" tiles the sale price (46.069 → 23.035). The
 * googletag `price`/`sale_price` pair misses the basket price, so it is not
 * used. Only the sale is walked now: the full catalogue was a search walk, and
 * no feed for it is usable (criteo.xml truncates prices: "38" for 76.997).
 */
export const SALE_PATH = "/indirimli-urunler";
const HTML_MAX_PAGES = Number(process.env.ALTINBAS_HTML_MAX_PAGES ?? 60);
/** Stop walking (and keep what is held) well inside the 300 s brand timeout. */
const HTML_BUDGET_MS = Number(process.env.ALTINBAS_HTML_BUDGET_MS ?? 220_000);

/** "13.400" / "1.234,50" → 13400 / 1234.5 (lira). */
export function trPrice(s: string | undefined | null): number {
  const t = String(s ?? "").trim();
  if (!/^\d{1,3}(\.\d{3})*(,\d+)?$|^\d+(,\d+)?$/.test(t)) return NaN;
  return Number(t.replace(/\./g, "").replace(",", "."));
}

/** The product type from the tile name ("0.10 Karat Pırlanta Tektaş Kolye" → "Kolye"); the last match wins. */
const TYPES = ["Kolye Ucu", "Kolye", "Küpe", "Yüzük", "Bileklik", "Bilezik", "Alyans", "Set", "Halhal", "Broş", "Piercing", "Saat", "Charm"];
export function altinbasType(name: string): string | null {
  const n = name.toLocaleLowerCase("tr");
  let best: { at: number; t: string } | null = null;
  for (const t of TYPES) {
    const at = n.lastIndexOf(t.toLocaleLowerCase("tr"));
    if (at >= 0 && (!best || at > best.at || (at === best.at && t.length > best.t.length))) best = { at, t };
  }
  return best?.t ?? null;
}

/**
 * Every photo of a tile, normalised to one size: two CDNs serve them
 * (`img-altinbas[store].mncdn.com/mnresize/W/H/…` and
 * `img.altinbasstore.com/resim/urun/…?w=W`), each in 350/400/600 sizes.
 */
export function altinbasImages(tile: string): string[] {
  const out = new Set<string>();
  for (const m of tile.matchAll(/https:\/\/img[.-]altinbas[a-z.]*\.com\/[^"\s,]+?\.(?:jpe?g|png|webp)(?:\?[^"\s,]*)?/gi)) {
    let u = m[0];
    if (u.includes(".mncdn.com/mnresize/")) u = u.replace(/\/mnresize\/\d+\/\d+\//, "/mnresize/600/600/");
    else if (u.startsWith("https://img.altinbasstore.com/")) u = u.replace(/\?.*$/, "?w=800");
    out.add(u);
  }
  return [...out];
}

/** Parse the tiles of one listing page. Pure. */
export function parseAltinbasTiles(html: string): ProductRecord[] {
  const out: ProductRecord[] = [];
  const chunks = html.split(/<div class="product-box\s+product-/).slice(1);
  for (const raw of chunks) {
    const t = raw.split("<!-- end product-box -->")[0];
    const g = /data-googletag="\{name:'((?:[^'\\]|\\.)*)',id:'([^']+)',url:'([^']+)'/.exec(t);
    if (!g) continue;
    const [, gName, code, href] = g;
    const oldP = trPrice(/extra-boxes-price-old-price">\s*([\d.,]+)/.exec(t)?.[1]);
    const newP = trPrice(/extra-boxes-price-new-price">\s*([\d.,]+)/.exec(t)?.[1]);
    const shown = trPrice(/class="sale-price\b[^"]*"[^>]*>\s*([\d.,]+)/.exec(t)?.[1]);
    const price = Number.isFinite(newP) && newP > 0 ? newP : shown;
    if (!Number.isFinite(price) || price <= 0 || !href.startsWith("/urun/")) continue;
    const imgs = altinbasImages(t);
    const name = (/class="product-name">\s*<a[^>]*>\s*([^<]+?)\s*<\/a>/.exec(t)?.[1] ?? gName).trim();
    out.push({
      brand,
      country: "TR",
      externalId: code,
      name,
      url: `${SITE}${href}`,
      imageUrl: imgs[0] ?? null,
      images: cleanGallery(imgs, imgs[0] ?? null),
      price: toMinor(price),
      // A strike price under a tenth of the price is a data error, not a deal.
      listPrice: Number.isFinite(oldP) && oldP > price && price >= oldP * 0.1 ? toMinor(oldP) : null,
      currency: "TRY",
      inStock: true,
      category: altinbasType(name),
      gender: altinbasGender(null, [name]),
      variants: null,
      colorName: null,
    });
  }
  return out;
}

async function fetchPage(page: number): Promise<string> {
  const url = `${SITE}${SALE_PATH}${page > 1 ? `?page=${page}` : ""}`;
  let err: unknown;
  for (let a = 0; a < 3; a++) {
    if (a) await sleep(2000 * a);
    try {
      return await getText(url, { country: "TR", timeoutMs: 45_000 });
    } catch (e) {
      err = e;
    }
  }
  throw err;
}

export async function listProducts(country: CountryCode = "TR"): Promise<ProductRecord[]> {
  if (country !== "TR") return [];
  const started = Date.now();
  const byId = new Map<string, ProductRecord>();
  for (let page = 1; page <= HTML_MAX_PAGES; page++) {
    if (page > 1) {
      if (Date.now() - started > HTML_BUDGET_MS) break;
      await sleep(PAUSE_MS);
    }
    let html: string;
    try {
      html = await fetchPage(page);
    } catch (e) {
      if (page === 1) throw e;
      break; // keep what is held; the sweep's half-guard covers a short walk
    }
    const rows = parseAltinbasTiles(html);
    if (page === 1 && !rows.length) throw new Error(`altinbas: ${SALE_PATH} had no product tiles (${html.length} bytes)`);
    let fresh = 0;
    for (const r of rows) if (!byId.has(r.externalId)) (byId.set(r.externalId, r), fresh++);
    if (!rows.length || fresh === 0) break; // past the last page the shop repeats or empties
  }
  const all = [...byId.values()];
  console.log(`altinbas/TR: ${all.length} sale tiles, ${all.filter((r) => r.listPrice != null).length} reduced`);
  return [...all.filter((r) => r.listPrice != null), ...all.filter((r) => r.listPrice == null)];
}
