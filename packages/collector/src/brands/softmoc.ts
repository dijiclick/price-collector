/**
 * SoftMoc (softmoc.com/ca, Canada only) — multi-brand shoe store, sale only.
 *
 * The sale page fills its grid from the site's own JSON service, the same call
 * its script makes (`LoadFullPage`):
 *
 *   GET https://www.softmoc.com/ca/jsonservices/json_itemgridandfilters_1.aspx
 *       ?queryString=/ca/sale?page=N&pageType=saleshoeshop
 *       &filtersBaseJson=[{"FilterType":"P","Value":"sale"}]&...
 *
 * 108 items a page, in CAD. Each has `RegularPrice` (struck through) and
 * `SalePrice`; a row is kept only when sale < regular. `BrandName` is the maker,
 * `GenderIDs` the section, `I_HaveSoldOut` the stock flag. The payload carries
 * per-store size stock and is ~1.3 MB a page, so the walk is capped at 14 pages.
 *
 * 2026-12-20: the JSON service now answers 406 to every non-browser caller
 * (GitHub runners, any header set; 15 failed runs), while the sale PAGE itself
 * still serves 200 and server-renders the same payload as
 * `var g_ssrJson = {...pagination, results...};` — `/ca/sale?page=N` carries
 * page N (verified on a runner: page 2 and 14). The walk reads that instead.
 *
 * 2026-12-21: the sale page answers IIS "401 - Unauthorized" when pages come
 * ~1 s apart (3 failed runs, died at page 8); 3 s apart every page is 200. The
 * walk now waits 3 s between pages, retries a 401/429 page after a back-off,
 * and keeps what it already has if a LATER page still refuses.
 */
import { cleanGallery, type ProductRecord } from "../types";
import { getText } from "../http";
import { toMinor } from "../normalize";
import type { CountryCode } from "../../../../lib/countries";

export const brand = "softmoc";

const SITE = "https://www.softmoc.com";
const API = `${SITE}/ca/jsonservices/json_itemgridandfilters_1.aspx`;
const PAGES = 14;
const CAP = 1500;
const PAUSE_MS = 3000;
const RETRY_MS = [8000, 20000];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The sale page itself; it server-renders the grid JSON (see header). */
export function htmlPageUrl(page: number): string {
  return `${SITE}/ca/sale${page > 1 ? `?page=${page}` : ""}`;
}

/** The `g_ssrJson` object embedded in a sale page, or null. Pure. */
export function ssrJson(html: string): any | null {
  const at = html.indexOf("g_ssrJson");
  if (at < 0) return null;
  const start = html.indexOf("{", at);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      if (--depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** The JSON service the page script calls (406 to collectors since 2026-12; kept for reference/tests). */
export function pageUrl(page: number): string {
  const q = new URLSearchParams({
    queryString: page > 1 ? `/ca/sale?page=${page}` : "/ca/sale",
    pageType: "saleshoeshop",
    collectionsId: "0",
    promopageId: "0",
    salePage: "0",
    filtersBaseJson: JSON.stringify([{ FilterType: "P", Value: "sale" }]),
    filtersJson: "[]",
    sortBy: "",
    storeId: "",
    getPageInfo: "1",
  });
  return `${API}?${q}`;
}

function genderOf(ids: unknown): ProductRecord["gender"] {
  const g = Array.isArray(ids) ? ids.map(String) : [];
  if (g.length && g.every((x) => /^(gir|boy|kid|gs|bs|ps|td|inf|yth|tod)/i.test(x))) return "cocuk";
  const w = g.some((x) => /^wo/i.test(x));
  const m = g.some((x) => /^m(e|n)/i.test(x));
  return w && !m ? "kadin" : m && !w ? "erkek" : null;
}

/** Map one grid item. Pure; null unless sale < regular. */
export function mapSoftMoc(x: any): ProductRecord | null {
  if (!x?.ItemID || !x?.ItemURL || x?.IsGiftCardItem) return null;
  const list = Number(x.RegularPrice);
  const price = Number(x.SalePrice);
  if (!(price > 0) || !(list > price)) return null;
  const make = String(x.OverwriteWebDisplayBrandName || x.BrandName || "").trim() || null;
  const desc = String(x.OnLineShortDesc || x.Description || "").trim();
  if (!desc) return null;
  const dash = desc.lastIndexOf(" - ");
  const title = dash > 0 ? desc.slice(0, dash) : desc;
  const colour = String(x.StyleColor_CopyFromPOS || x.Color || "").trim() || (dash > 0 ? desc.slice(dash + 3) : null);
  const img = [x.Thumbnail_X6, x.Thumbnail_X].find((u) => typeof u === "string" && u) ?? null;
  return {
    brand,
    country: "CA",
    externalId: String(x.ItemID),
    name: make && !title.toLowerCase().includes(make.toLowerCase()) ? `${make} ${title}` : title,
    url: SITE + String(x.ItemURL),
    imageUrl: img,
    images: cleanGallery([img], img),
    price: toMinor(price),
    listPrice: toMinor(list),
    currency: "CAD",
    inStock: !x.I_HaveSoldOut,
    category: typeof x.Department === "string" && x.Department ? x.Department : null,
    maker: make,
    gender: genderOf(x.GenderIDs),
    variants: null,
    groupKey: null,
    colorName: colour || null,
  };
}

type Fetch = (url: string) => Promise<string>;

const defaultFetch = (country: CountryCode): Fetch => (url) =>
  getText(url, {
    country,
    timeoutMs: 60_000,
    headers: { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
  });

/** Fetch one page, retrying the rate-limit answers (401/429) after a back-off. */
export async function fetchPage(url: string, fetch: Fetch, waits: number[] = RETRY_MS): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(url);
    } catch (err) {
      const limited = /HTTP (401|429)\b/.test(String((err as Error)?.message ?? err));
      if (!limited || attempt >= waits.length) throw err;
      await sleep(waits[attempt]);
    }
  }
}

export async function listSoftMoc(
  country: CountryCode,
  opts: { fetch?: Fetch; pauseMs?: number; retryMs?: number[] } = {},
): Promise<ProductRecord[]> {
  if (country !== "CA") return [];
  const fetch = opts.fetch ?? defaultFetch(country);
  const byId = new Map<string, ProductRecord>();
  for (let page = 1; page <= PAGES; page++) {
    if (page > 1) await sleep(opts.pauseMs ?? PAUSE_MS);
    let html: string;
    try {
      html = await fetchPage(htmlPageUrl(page), fetch, opts.retryMs);
    } catch (err) {
      // A later page that still refuses: keep the pages already read.
      if (page > 1 && byId.size) {
        console.warn(`softmoc: stopped at page ${page}: ${(err as Error)?.message ?? err}`);
        break;
      }
      throw err;
    }
    const d = ssrJson(html);
    if (!d) throw new Error(`softmoc: page ${page} carried no g_ssrJson (${html.length} bytes)`);
    const rows: any[] = Array.isArray(d?.results) ? d.results : [];
    if (!rows.length && page === 1) throw new Error("softmoc: sale grid returned no products");
    if (Number(d?.pagination?.CurrentPage) !== page && rows.length) throw new Error(`softmoc: asked page ${page}, got ${d?.pagination?.CurrentPage}`);
    for (const x of rows) {
      const r = mapSoftMoc(x);
      if (r && !byId.has(r.externalId)) byId.set(r.externalId, r);
    }
    if (page >= Number(d?.pagination?.TotalPages ?? 0)) break;
  }
  const all = [...byId.values()];
  return [...all.filter((r) => r.inStock), ...all.filter((r) => !r.inStock)].slice(0, CAP);
}

export const listProducts = listSoftMoc;
