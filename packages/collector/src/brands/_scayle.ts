/**
 * SCAYLE storefronts (Nuxt "storefront-application"): s.Oliver and TOM TAILOR
 * in Germany (2026-10-21).
 *
 * Every SCAYLE storefront exposes its own server's RPC bridge,
 * `POST <site>/api/rpc/<method>` with `{ payload }` — the exact call the
 * product grid makes in the shopper's browser. `getProductsByCategory`
 * returns a page of products with per-size stock, EANs and prices in cents
 * (`withTax`, and `beforeSaleWithTax` when SCAYLE has a sale reduction on it).
 * No key, no cookie: the shop is picked by the `x-shop-id` header (s.Oliver
 * also maps it from the domain). Both answer a GitHub runner 200 (probe runs
 * 39613147946 and 39613942935, 2026-10-21).
 *
 * The `with` projection keeps a page of 100 at ~0.9 MB raw / ~100 KB gzip;
 * without it a page is ~5 MB. The RPC caps `perPage` at 100.
 *
 * Collected: the shop's women's and men's SALE categories (kids skipped),
 * reduced rows only (`beforeSaleWithTax` > price — SCAYLE's own sale
 * reduction, the price the shop struck through; EU Omnibus applies), in-stock
 * first, capped. Gender comes from which tree the row was found in.
 */
import { cleanGallery, type ProductRecord, type SizeVariant } from "../types";
import { getJson } from "../http";
import type { CountryCode } from "../../../../lib/countries";

export type ScayleSlug = "soliver" | "tomtailor" | "comma";

export interface ScayleShop {
  slug: ScayleSlug;
  /** Storefront origin; the RPC lives at `${origin}/api/rpc`. */
  origin: string;
  /** Path prefix of product pages (TOM TAILOR runs every locale under `/de`). */
  pagePrefix: string;
  /**
   * What ends a product URL: s.Oliver routes `/p/<slug>-<id>`, TOM TAILOR
   * `/de/p/<slug>-<referenceKey>` (e.g. `-1042510_10899`). The slug itself is
   * ignored by both (probe run 39615070664: `/de/p/x-1042510_10899` → 200).
   */
  urlKey: "id" | "referenceKey";
  shopId: number;
  /** Sale categories and the gender of everything under each. */
  sale: { id: number; gender: "kadin" | "erkek"; pages: number }[];
  /** Product-level attribute keys to fetch. */
  attributes: string[];
  /** Attribute keys (in order) that hold the product type, e.g. "Kleid". */
  typeKeys: string[];
  /** Attribute keys (in order) that hold the colour name. */
  colorKeys: string[];
  /** Turn an image URL from the API into one the app should load. */
  image?: (url: string) => string;
  /**
   * How the storefront's RPC bridge takes a read: older storefronts POST
   * `{ payload }`, newer ones (comma, 2026-11) GET `?payload=<json>` and answer
   * a POST with a redirect page.
   */
  rpc?: "post" | "get";
  /** Appended to product URLs (comma's canonical ends in a slash). */
  urlSuffix?: string;
  /**
   * Whole-catalogue trees walked when the sale is (nearly) over, so the brand
   * page stays filled and the next markdown lands as a price drop.
   */
  catalogue?: { id: number; gender: "kadin" | "erkek"; pages: number }[];
}

export const SCAYLE_SHOPS: Record<ScayleSlug, Partial<Record<CountryCode, ScayleShop>>> = {
  soliver: {
    DE: {
      slug: "soliver",
      origin: "https://www.soliver.de",
      pagePrefix: "",
      urlKey: "id",
      shopId: 10014,
      // /damen/sale ~5.5k, /herren/sale ~2k (getCategoryByPath, 2026-10-21).
      sale: [
        { id: 641, gender: "kadin", pages: 10 },
        { id: 452, gender: "erkek", pages: 6 },
      ],
      attributes: ["name", "brand", "classDigiCore20", "mainClassDigiCore20", "colorBase"],
      typeKeys: ["classDigiCore20", "mainClassDigiCore20"],
      colorKeys: ["colorBase"],
      // Amplience: the bare URL is a ~1 MB original; `w`/`fmt` give a ~30 KB JPEG.
      image: (u) => (u.includes("media.soliver.com") && !u.includes("?") ? `${u}?w=800&fmt=jpg` : u),
      // 2026-12-11: s.Oliver moved to the newer storefront build, as TOM TAILOR
      // did on 11-12 — POST now answers 405 on runners (301 to a trailing-slash
      // URL elsewhere) in all six shops; GET ?payload= returns the products.
      rpc: "get",
    },
  },
  tomtailor: {
    DE: {
      slug: "tomtailor",
      origin: "https://www.tom-tailor.de",
      pagePrefix: "/de",
      urlKey: "referenceKey",
      shopId: 1501,
      // /de/c/damen/sale/10 ~1.2k, /de/c/herren/sale/1809. Black Friday
      // 2026-11-22: 1,617 and 1,216 products (17 and 13 pages) in AT/NL — the
      // old 10/6 page caps cut both trees and halved the rows for 7 runs.
      // The walk stops at the tree's own last page, so these are ceilings.
      sale: [
        { id: 10, gender: "kadin", pages: 30 },
        { id: 1809, gender: "erkek", pages: 24 },
      ],
      attributes: ["name", "brand", "subGroupNameMappedGenericArticle", "produktgruppe", "suchFarbeTTShopFarbname", "color"],
      typeKeys: ["subGroupNameMappedGenericArticle", "produktgruppe"],
      colorKeys: ["color", "suchFarbeTTShopFarbname"],
      // 2026-11-12: the storefront moved to the newer build — POST now answers
      // 404 on runners (302 elsewhere); GET ?payload= returns the products.
      rpc: "get",
      // 2026-12-04: Black Friday ended and the sale trees shrank to 1 product
      // each (DE, AT, CH, NL, BE: 2-3 rows a run, quality 5/5 prices differ).
      // Damen/Bekleidung (7, ~2.5k) and Herren/Bekleidung (1806, ~2k) are
      // the full-price fallback; 8 + 7 pages fill the 1,500 cap.
      catalogue: [
        { id: 7, gender: "kadin", pages: 8 },
        { id: 1806, gender: "erkek", pages: 7 },
      ],
    },
  },
  comma: {},
};

/**
 * comma (s.Oliver Group, women only), added 2026-11-10. A newer storefront
 * build on the same SCAYLE tenant family: the RPC is a GET with the payload in
 * the query string, the shop id header is required, and the whole sale is one
 * tree (/sale, id 2700 — 1,122 products in DE, 1,127 AT, 1,107 CH that day).
 * Runner: probe run 42799416687 (DE 200 EUR, CH 200 CHF).
 */
const COMMA: [CountryCode, string, number][] = [
  ["DE", "https://www.comma-store.de", 10028],
  ["AT", "https://www.comma-store.at", 10029],
  ["CH", "https://www.comma-store.ch", 10030],
];
for (const [cc, origin, shopId] of COMMA) {
  SCAYLE_SHOPS.comma[cc] = {
    slug: "comma",
    origin,
    pagePrefix: "",
    urlKey: "id",
    shopId,
    sale: [{ id: 2700, gender: "kadin", pages: 14 }],
    attributes: ["name", "brand", "classDigiCore20", "mainClassDigiCore20", "colorBase"],
    typeKeys: ["classDigiCore20", "mainClassDigiCore20"],
    colorKeys: ["colorBase"],
    image: (u) => (u.includes("media.soliver.com") && !u.includes("?") ? `${u}?w=800&fmt=jpg` : u),
    rpc: "get",
    urlSuffix: "/",
  };
}

/**
 * The same two storefronts in other countries (2026-10-21). Each country is
 * its own SCAYLE shop on its own domain, with the SAME category ids (sale
 * trees 641/452 at s.Oliver, 10/1809 at TOM TAILOR — getRootCategories per
 * shop) and the same attributes; only origin, shop id and TOM TAILOR's locale
 * prefix differ. Prices come in the shop's currency (CHF in Switzerland).
 */
const SCAYLE_INTL: [ScayleSlug, CountryCode, string, number, string?][] = [
  ["soliver", "AT", "https://www.soliver.at", 10015],
  ["soliver", "CH", "https://www.soliver.ch", 10016],
  ["soliver", "NL", "https://www.soliver.nl", 10020],
  ["soliver", "BE", "https://www.soliver-online.be", 10018],
  ["soliver", "FR", "https://www.soliver.fr", 10025],
  ["tomtailor", "AT", "https://www.tom-tailor.at", 1504, "/de"],
  ["tomtailor", "CH", "https://www.tom-tailor.ch", 1505, "/de"],
  ["tomtailor", "NL", "https://www.tom-tailor.nl", 1502, "/nl"],
  ["tomtailor", "BE", "https://www.tom-tailor.be", 1506, "/nl"],
];
for (const [slug, cc, origin, shopId, prefix] of SCAYLE_INTL) {
  const de = SCAYLE_SHOPS[slug].DE!;
  SCAYLE_SHOPS[slug][cc] = { ...de, origin, shopId, pagePrefix: prefix ?? de.pagePrefix };
}

const PER_PAGE = 100; // the RPC's ceiling
const CAP = 1500;
const PAUSE_MS = Number(process.env.SCAYLE_PAUSE_MS ?? 300);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The request body for one page — `with` is what keeps a page small. */
export function rpcBody(shop: ScayleShop, categoryId: number, page: number): string {
  return JSON.stringify({
    payload: {
      categoryId,
      page,
      perPage: PER_PAGE,
      with: {
        attributes: { withKey: shop.attributes },
        variants: { attributes: { withKey: ["size", "ean"] }, lowestPriorPrice: true },
        images: { attributes: { withKey: ["imageType"] } },
        priceRange: true,
        lowestPriorPrice: true,
      },
    },
  });
}

const one = (a: any): any => (Array.isArray(a?.values) ? a.values[0] : a?.values);
const label = (attrs: any, keys: string[]): string | null => {
  for (const k of keys) {
    const v = String(one(attrs?.[k])?.label ?? "").trim();
    if (v) return v;
  }
  return null;
};

/** "Kleid mit Wasserfall-Ausschnitt" → "kleid-mit-wasserfall-ausschnitt" (the storefront ignores the slug; the id routes). */
export const slugify = (s: string): string =>
  s
    .toLowerCase()
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** Per-size stock. ≤ 3 left reads as low stock, like the other SCAYLE adapters' feeds. */
export function sizesOf(p: any): SizeVariant[] {
  const out: SizeVariant[] = [];
  const seen = new Set<string>();
  for (const v of Array.isArray(p?.variants) ? p.variants : []) {
    const size = String(one(v?.attributes?.size)?.label ?? "").trim();
    if (!size || seen.has(size)) continue;
    seen.add(size);
    const q = Number(v?.stock?.quantity ?? 0);
    const sellable = v?.stock?.isSellableWithoutStock === true;
    out.push({ label: size, availability: q > 3 || sellable ? "in_stock" : q > 0 ? "low_on_stock" : "out_of_stock" });
  }
  return out;
}

/**
 * Map one product. Pure. Null unless SCAYLE itself has it reduced — or, with
 * `fullPrice`, a row at its regular price (listPrice null) for the between-
 * sales top-up.
 */
export function mapScayle(
  shop: ScayleShop,
  country: CountryCode,
  p: any,
  gender: ProductRecord["gender"],
  opts: { fullPrice?: boolean } = {},
): ProductRecord | null {
  if (!p?.id || p.isActive === false) return null;
  const key = shop.urlKey === "id" ? String(p.id) : String(p.referenceKey ?? "");
  if (!key) return null;
  const min = p.priceRange?.min ?? p.variants?.[0]?.price;
  const price = Number(min?.withTax);
  if (!Number.isFinite(price) || price <= 0) return null;
  const before = Number(min?.beforeSaleWithTax);
  // EU Omnibus: when SCAYLE knows the lowest price of the last 30 days, that is
  // the honest reference — and a row already this cheap within 30 days is not
  // a fresh markdown. Most rows carry none (s.Oliver 2026-10-21: 90 of 100).
  const low = Number(p.lowestPriorPrice?.withTax);
  let was: number | null = null;
  if (Number.isFinite(before) && before > price && !(Number.isFinite(low) && low > 0 && low <= price)) {
    was = Number.isFinite(low) && low > price && low < before ? low : before;
  }
  if (was == null && !opts.fullPrice) return null;
  const name = label(p.attributes, ["name"]);
  if (!name) return null;

  const imgs = (Array.isArray(p.images) ? p.images : [])
    .map((im: any) => (typeof im?.url === "string" ? im.url : null))
    // s.Oliver lists each shot twice, `_front` and `_frontfs` (full-screen crop).
    .filter((u: string | null): u is string => !!u && !/fs$/.test(u))
    .map((u: string) => (shop.image ? shop.image(u) : u));
  // A model/front shot first when there is one, rather than a flat lay.
  const lead = imgs.find((u: string) => /_front\b|_front\?/.test(u)) ?? imgs[0] ?? null;

  const sizes = sizesOf(p);
  const barcodes = [
    ...new Set<string>(
      (Array.isArray(p.variants) ? p.variants : [])
        .map((v: any) => String(one(v?.attributes?.ean)?.value ?? ""))
        .filter((e: string) => /^\d{8,14}$/.test(e)),
    ),
  ];
  const inStock = p.isSoldOut !== true && (sizes.length === 0 || sizes.some((s) => s.availability !== "out_of_stock"));
  const color = label(p.attributes, shop.colorKeys);

  return {
    brand: shop.slug,
    country,
    externalId: String(p.id),
    name,
    url: `${shop.origin}${shop.pagePrefix}/p/${slugify(name) || "p"}-${key}${shop.urlSuffix ?? ""}`,
    imageUrl: lead,
    images: cleanGallery(imgs, lead),
    price,
    listPrice: was,
    currency: String(min?.currencyCode ?? "EUR"),
    inStock,
    barcodes: barcodes.length ? barcodes : null,
    category: label(p.attributes, shop.typeKeys),
    gender,
    variants: sizes.length ? { colors: color ? [color] : [], sizes } : null,
    groupKey: p.masterKey ? `${shop.slug}:${p.masterKey}` : null,
    colorName: color,
  };
}

/** Below this many deals the sale is over and the catalogue top-up runs. */
export const THIN_SALE = 50;

export async function listScayle(slug: ScayleSlug, country: CountryCode): Promise<ProductRecord[]> {
  const shop = SCAYLE_SHOPS[slug]?.[country];
  if (!shop) return [];
  const byId = new Map<string, ProductRecord>();
  // Sale-tree rows the Omnibus rule rejects (already this cheap within 30
  // days) are kept at their real price with no list price, not dropped: after
  // Black Friday 98% of TOM TAILOR's 2,866 sale rows sat above their BF price,
  // the walk returned 299, and the other rows kept their BF price as a live
  // deal in the DB (2026-12-12: 1500 -> 299 for 3 runs, quality 4/5 DE prices
  // below the shop's). Returning them overwrites the price and clears the deal.
  const calls = await walkTrees(shop, country, shop.sale, byId, true);
  const deals = [...byId.values()].filter((r) => r.listPrice != null).length;
  let extra = 0;
  if (deals < THIN_SALE && shop.catalogue?.length) {
    // Deals first; the full-price rows only fill in behind them.
    extra = await walkTrees(shop, country, shop.catalogue, byId, true, true);
  }
  const all = [...byId.values()];
  const rank = (r: ProductRecord) => (r.listPrice != null ? 0 : 2) + (r.inStock ? 0 : 1);
  const out = all
    .map((r, i) => ({ r, i }))
    .sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i)
    .map(({ r }) => r)
    .slice(0, CAP);
  console.log(
    `${slug}/${country}: ${calls + extra} pages, ${deals} reduced, ${all.length - deals} at regular price` +
      (extra ? " (catalogue top-up)" : "") +
      `, kept ${out.length}`,
  );
  return out;
}

async function walkTrees(
  shop: ScayleShop,
  country: CountryCode,
  trees: { id: number; gender: "kadin" | "erkek"; pages: number }[],
  byId: Map<string, ProductRecord>,
  fullPrice: boolean,
  /** A top-up never throws: the deals already held must survive it. */
  soft = false,
): Promise<number> {
  const url = `${shop.origin}/api/rpc/getProductsByCategory`;
  let calls = 0;
  for (const cat of trees) {
    for (let page = 1; page <= cat.pages; page++) {
      if (calls++) await sleep(PAUSE_MS);
      let data: any;
      try {
        const body = rpcBody(shop, cat.id, page);
        data =
          shop.rpc === "get"
            ? await getJson<any>(`${url}?payload=${encodeURIComponent(JSON.stringify(JSON.parse(body).payload))}`, {
                country,
                headers: { "x-shop-id": String(shop.shopId) },
                retries: 2,
                timeoutMs: 45_000,
              })
            : await getJson<any>(url, {
                country,
                method: "POST",
                headers: { "content-type": "application/json", "x-shop-id": String(shop.shopId) },
                body,
                retries: 2,
                timeoutMs: 45_000,
              });
      } catch (err) {
        // The first page of the first tree failing means the route is down: throw
        // (the stored rows stay). A later page failing just ends that tree.
        if (!soft && byId.size === 0 && page === 1) throw err;
        break;
      }
      const rows: any[] = Array.isArray(data?.products) ? data.products : [];
      for (const p of rows) {
        const r = mapScayle(shop, country, p, cat.gender, { fullPrice });
        if (r && !byId.has(r.externalId)) byId.set(r.externalId, r);
      }
      const last = Number(data?.pagination?.last ?? 0);
      if (!rows.length || page >= last) break;
    }
  }
  return calls;
}
