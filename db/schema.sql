CREATE TABLE IF NOT EXISTS products (
  id                  SERIAL PRIMARY KEY,
  brand               TEXT NOT NULL,
  external_id         TEXT NOT NULL,
  name                TEXT NOT NULL,
  url                 TEXT NOT NULL,
  image_url           TEXT,
  category            TEXT,
  product_type        TEXT,
  variants            JSONB,
  group_key           TEXT,
  color_name          TEXT,
  current_price       INTEGER NOT NULL,
  current_list_price  INTEGER,
  currency            TEXT NOT NULL DEFAULT 'TRY',
  in_stock            BOOLEAN NOT NULL DEFAULT TRUE,
  first_seen          TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (brand, external_id)
);

-- Fingerprint of the last-written mutable payload. The collector compares it
-- before writing: a run that finds a product unchanged (the common case — Beymen
-- reports ~43.5k products and 2 real changes) only needs its last_seen bumped,
-- not a 16-column rewrite. Nullable so existing rows simply look "changed" once.
ALTER TABLE products ADD COLUMN IF NOT EXISTS content_hash TEXT;

-- Second taxonomy level under the big types (Pantolon/Etek/Jean under "alt").
-- Classified from the name like product_type, because the brands' own category
-- field cannot carry a taxonomy — see PRODUCT_SUBTYPES in lib/productTypes.ts.
ALTER TABLE products ADD COLUMN IF NOT EXISTS product_subtype TEXT;
-- Dropped 2026-12-02 (~1 scan/day each over 36 days, ~670 MB of index writes on every non-HOT products update while the box sat at 60% iowait): products_subtype_idx. Never re-add a products index here without checking pg_stat_user_indexes: the collector applies this file every run and a plain CREATE INDEX locks products for minutes.

-- Colour families the product is sold in (lib/colors.ts): the feed's colour
-- filter matches any-of. Derived at write time from the colour field, the
-- colour list in variants, and — failing both — the product name.
ALTER TABLE products ADD COLUMN IF NOT EXISTS color_families TEXT[];
-- Dropped 2026-12-02 (~1 scan/day each over 36 days, ~670 MB of index writes on every non-HOT products update while the box sat at 60% iowait): products_color_families_idx. Never re-add a products index here without checking pg_stat_user_indexes: the collector applies this file every run and a plain CREATE INDEX locks products for minutes.

-- Barcodes printed on the physical tags (EAN-13/UPC). An ARRAY because brands
-- issue one per size — a shopper scans the tag of the size in their hand, not a
-- product-level code. Null where the brand publishes none; those resolve by
-- article number instead. GIN so `$1 = ANY(barcodes)` stays indexed.
ALTER TABLE products ADD COLUMN IF NOT EXISTS barcodes TEXT[];
CREATE INDEX IF NOT EXISTS products_barcodes_idx ON products USING GIN (barcodes);

CREATE TABLE IF NOT EXISTS snapshots (
  id          SERIAL PRIMARY KEY,
  product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  price       INTEGER NOT NULL,
  list_price  INTEGER,
  in_stock    BOOLEAN NOT NULL,
  ts          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_snapshots_product_ts ON snapshots(product_id, ts DESC);

CREATE TABLE IF NOT EXISTS events (
  id          SERIAL PRIMARY KEY,
  product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  type        TEXT NOT NULL,
  old_price   INTEGER,
  new_price   INTEGER NOT NULL,
  pct         INTEGER,
  ts          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts DESC);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);

CREATE TABLE IF NOT EXISTS subscribers (
  email       TEXT PRIMARY KEY,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified    BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS watchlist (
  id          SERIAL PRIMARY KEY,
  email       TEXT NOT NULL,
  product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (email, product_id)
);

ALTER TABLE events ADD COLUMN IF NOT EXISTS notified_at TIMESTAMPTZ;
ALTER TABLE products ADD COLUMN IF NOT EXISTS product_type TEXT;
-- Dropped 2026-12-02 (~1 scan/day each over 36 days, ~670 MB of index writes on every non-HOT products update while the box sat at 60% iowait): idx_products_type. Never re-add a products index here without checking pg_stat_user_indexes: the collector applies this file every run and a plain CREATE INDEX locks products for minutes.
ALTER TABLE products ADD COLUMN IF NOT EXISTS variants JSONB;
ALTER TABLE products ADD COLUMN IF NOT EXISTS group_key TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS color_name TEXT;
CREATE INDEX IF NOT EXISTS idx_products_group ON products(group_key);

-- Push notifications (device tokens + per-device watchlist; v1.1)
CREATE TABLE IF NOT EXISTS push_devices (
  token       TEXT PRIMARY KEY,
  platform    TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Which language to write this device's notifications in. Nullable: devices
-- that synced before this shipped keep arriving without it, and null means
-- Turkish, which is what they were already being sent.
ALTER TABLE push_devices ADD COLUMN IF NOT EXISTS lang TEXT;
-- The language a person reads, for the copy WE write: pushes and alert emails.
-- On subscribers rather than watchlist because it belongs to the person, not to
-- each product they watch. NULL is "never told us" and means Turkish, which is
-- what every existing row was already receiving.
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS lang TEXT;

CREATE TABLE IF NOT EXISTS push_watch (
  token       TEXT NOT NULL REFERENCES push_devices(token) ON DELETE CASCADE,
  product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  target      INTEGER,
  PRIMARY KEY (token, product_id)
);

-- Size the user cares about (colour is already the product row). Nullable; used
-- to annotate drop alerts and drive back-in-stock notifications.
ALTER TABLE push_watch ADD COLUMN IF NOT EXISTS size TEXT;
-- "Aldım" (2026-10-10): what the user paid (minor units) and when. A drop below
-- it within 30 days pushes a refund nudge (packages/collector/src/push.ts).
ALTER TABLE push_watch ADD COLUMN IF NOT EXISTS bought_price INTEGER;
ALTER TABLE push_watch ADD COLUMN IF NOT EXISTS bought_at TIMESTAMPTZ;
ALTER TABLE watchlist ADD COLUMN IF NOT EXISTS size TEXT;
-- Target price (minor units): when set, only alert once the price is at/below it.
-- push_watch already has `target`; mirror it on the email watchlist.
ALTER TABLE watchlist ADD COLUMN IF NOT EXISTS target INTEGER;
-- On a back_in_stock event, which size returned (null = the whole product).
ALTER TABLE events ADD COLUMN IF NOT EXISTS size TEXT;

ALTER TABLE events ADD COLUMN IF NOT EXISTS push_notified_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_push_watch_product ON push_watch (product_id);

-- Gender segment, stamped by adapters at crawl time ('kadin'|'erkek'|'cocuk';
-- NULL = unknown/unisex — cosmetics brands mostly). The stored category text
-- can't recover this (it holds product types / collection names), so only the
-- adapter, which knows which section tree it walked, can set it.
ALTER TABLE products ADD COLUMN IF NOT EXISTS gender TEXT;
-- Dropped 2026-12-02 (~1 scan/day each over 36 days, ~670 MB of index writes on every non-HOT products update while the box sat at 60% iowait): idx_products_gender. Never re-add a products index here without checking pg_stat_user_indexes: the collector applies this file every run and a plain CREATE INDEX locks products for minutes.

-- Optional accounts. Everything in the app works without one; signing in only
-- unties the tracked list from a single phone, so nothing here is on the read
-- path for products, prices or charts.
CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  email         TEXT,
  provider      TEXT NOT NULL,
  -- The provider's stable subject id, and the real join key: a person can change
  -- the email on their Google account, and Apple hands out a relay address that
  -- changes if they unlink and re-link. Matching on email would strand them.
  provider_sub  TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_sub)
);

CREATE TABLE IF NOT EXISTS sessions (
  token       TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

-- The tracked list, once it belongs to an account rather than a device.
CREATE TABLE IF NOT EXISTS user_watch (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  target      INTEGER,
  size        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, product_id)
);

-- One-time email sign-in codes.
--
-- Only the HASH is stored, exactly as for sessions: a leaked table must not be
-- a set of working codes. `attempts` is what makes a 6-digit secret safe — a
-- million guesses is nothing over HTTP, so the row dies after a handful of
-- wrong tries rather than relying on the code's length.
CREATE TABLE IF NOT EXISTS email_codes (
  email       TEXT PRIMARY KEY,
  code_hash   TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  -- Send throttling lives here rather than in a separate table: one row per
  -- address already exists, and re-sending overwrites it.
  sent_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  sends       INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS email_codes_expiry_idx ON email_codes(expires_at);

-- ---------------------------------------------------------------------------
-- Multi-country, PHASE A (2026-09-20).
--
-- A product is "this listing at this shop", and a Turkish and an Emirati Zara
-- row are two listings: different price, url, stock and currency. So identity
-- gains country rather than any cross-country link, and every id downstream —
-- watchlist, push_watch, user_watch, lists, inbox — keeps pointing at the same
-- row it always did.
--
-- DEFAULT 'TR' is what makes this safe on the live database: the existing
-- ~160k rows ARE the Turkish catalogue, so backfilling them is the identity
-- they already had.
--
-- The migrator splits on ";\n", so one statement per block and no semicolons
-- inside a comment.
ALTER TABLE products ADD COLUMN IF NOT EXISTS country TEXT NOT NULL DEFAULT 'TR';

-- The product page's photo gallery (2026-10-03), image_url first. URLs only —
-- photos are hotlinked from the brands' CDNs, never stored. Its own table, not
-- a products column: ~1.8M products x ~5 URLs is ~1 GB, and inline it would
-- widen every products row ~40%, which the feed scans. Only the product page
-- reads it, by primary key. No row = no gallery; the app shows image_url alone.
CREATE TABLE IF NOT EXISTS product_images (
  product_id  INTEGER PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  urls        TEXT[] NOT NULL
);

-- The real key from here on. Both writers (the collector's upsertChanged and
-- lib/db.ts's upsertLiveProduct) conflict on it, and ON CONFLICT works from a
-- unique INDEX alone — which is why the old two-column CONSTRAINT can be
-- dropped in a later commit rather than swapped atomically.
CREATE UNIQUE INDEX IF NOT EXISTS products_brand_country_external_idx
  ON products (brand, country, external_id);

-- Every read is "this country's catalogue, optionally this brand".
CREATE INDEX IF NOT EXISTS idx_products_country_brand ON products (country, brand);

-- PHASE C (2026-09-20, a later commit than A on purpose).
--
-- The old two-column key is what rejects the first non-TR Inditex or Guess row:
-- their external ids are identical across countries — Massimo Dutti's
-- l06431733 is that jacket in AE and in TR, Guess's HWSG2237230-ESP is the same
-- objectID in every Algolia index — so it has to go before any non-TR market is
-- enabled.
--
-- It goes AFTER phase A and after the lib/db.ts write path is deployed, never
-- before: both writers now infer ON CONFLICT from
-- products_brand_country_external_idx, and dropping this while anything still
-- conflicted on two columns would leave a window with no product identity at
-- all — the collector inserting a fresh row every sweep instead of updating.
--
-- Uniqueness is not loosened here, it is re-keyed. lib/db-phase-c.test.ts
-- asserts both halves: one reference can exist in two markets, and a true
-- duplicate is still refused.
ALTER TABLE products DROP CONSTRAINT IF EXISTS products_brand_external_id_key
;

-- ---------------------------------------------------------------------------
-- The subscription paywall (2026-09-20). Turkey only; see lib/paywall.ts.
--
-- Entitlement is keyed to the anonymous INSTALL, not to a person: there are no
-- accounts, and Apple requires a purchase to work without one. The store signs
-- the install id into the transaction itself (appAccountToken on iOS,
-- obfuscatedAccountId on Play), so the link below is something the store
-- attests to rather than something a client claims.
--
-- Everything here ships dark: nothing reads it until PAYWALL_STOREFRONTS names
-- a storefront.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS iap_subscriptions (
  id              SERIAL PRIMARY KEY,
  platform        TEXT NOT NULL,              -- 'ios' | 'android'
  -- iOS: originalTransactionId. Android: sha256 of the purchase token, because
  -- the raw token is long and we already store it separately below.
  store_key       TEXT NOT NULL,
  -- Android only, and the reason a renewal needs no webhook: holding the token
  -- means the server can re-ask Google what the state is at any time.
  purchase_token  TEXT,
  product_id      TEXT NOT NULL,
  status          TEXT NOT NULL,              -- active | grace | expired | revoked
  environment     TEXT NOT NULL,              -- Production | Sandbox | Xcode
  storefront      TEXT,
  started_at      TIMESTAMPTZ,
  expires_at      TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (platform, store_key)
);

-- Which installs a subscription has been claimed by. More than one is normal
-- and intended — a second phone, or a reinstall that wiped AsyncStorage and got
-- a fresh id — which is why Restore Purchases works and why the count is
-- capped in code (lib/legal.ts INSTALL_LINK_CAP) rather than here.
CREATE TABLE IF NOT EXISTS iap_installs (
  install_id       UUID NOT NULL,
  subscription_id  INTEGER NOT NULL REFERENCES iap_subscriptions(id) ON DELETE CASCADE,
  linked_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (install_id, subscription_id)
);
CREATE INDEX IF NOT EXISTS idx_iap_installs_install ON iap_installs (install_id);

-- The device side. install_id is what joins a push token to an entitlement;
-- storefront is what the STORE said (never the catalogue picker, which is free).
ALTER TABLE push_devices ADD COLUMN IF NOT EXISTS install_id UUID;
ALTER TABLE push_devices ADD COLUMN IF NOT EXISTS storefront TEXT;
-- A cache of the answer, for readability in the console and for the collector
-- to join on later if it ever needs to. The source of truth is iap_subscriptions.
ALTER TABLE push_devices ADD COLUMN IF NOT EXISTS premium_until TIMESTAMPTZ;

-- How many products this device was ALREADY tracking when the paywall first
-- met it. NULL means "never measured"; the first sync after the cap goes live
-- fills it from this token's existing push_watch rows and never lowers it.
--
-- This is the server's half of grandfathering, and it is deliberately derived
-- from our own rows rather than from anything the client sends — a patched app
-- cannot claim to have had fifty products. The device derives the same number
-- from its own persisted watch map, so the two sides agree without trusting
-- each other.
ALTER TABLE push_devices ADD COLUMN IF NOT EXISTS grandfathered_cap INTEGER;
CREATE INDEX IF NOT EXISTS idx_push_devices_install ON push_devices (install_id)
  WHERE install_id IS NOT NULL
;

-- ---------------------------------------------------------------------------
-- Url lookups (2026-09-25). findProductByUrl matches `url = ANY(...)` and
-- `url LIKE prefix || '%'`, and with no index on url both were a scan of the
-- whole table (~1.8M rows, 1-2s each on production). text_pattern_ops serves
-- both: equality and left-anchored LIKE under a non-C collation.
--
-- Built on production by hand with CREATE INDEX CONCURRENTLY, so this line is
-- a no-op there. Never let a plain CREATE INDEX on products be the first to
-- build an index on a live database - it blocks the collector's writes for the
-- whole build.
CREATE INDEX IF NOT EXISTS idx_products_url_pattern ON products (url text_pattern_ops);

-- ---------------------------------------------------------------------------
-- The deal feed (2026-09-30). /api/shelves and /api/deals only ever look at
-- in-stock, discounted, imaged rows of one market - ~40k of TR's ~185k - but
-- with no index for that the planner walked every TR row by country: 7,3s on
-- the database, 28s at the endpoint on a cache miss, and the iOS Deals tab sat
-- on skeletons. The predicate is the literal prefix of DISCOUNTED and the feed
-- gates in lib/db.ts, so every feed query implies it; last_seen serves FRESH.
-- Measured after: 129ms on the database, under 1s at the endpoint uncached.
--
-- Built on production by hand with CREATE INDEX CONCURRENTLY (same reason as
-- above), so this line is a no-op there.
--
-- REPLACED 2026-10-10 by idx_products_feed_country below. Keying it on
-- last_seen made EVERY update of products non-HOT — a column in any index key
-- or predicate blocks HOT for the whole table, and the collector bumps
-- last_seen on every product it sees (~2M rows a cycle). Measured: 240k
-- updates in 3 minutes, 0 HOT. Each one wrote a new entry into all eleven
-- indexes (~1.2 GB), left ~1.1M dead tuples per cycle, and kept autovacuum
-- rescanning those indexes every run. FRESH is a cheap filter on the rows the
-- predicate already narrows, so the index does not need it.
--
-- The old index is dropped by hand (DROP INDEX CONCURRENTLY idx_products_feed)
-- once the public collector repo carries this file — while an older copy
-- still lists it, its migrate() would rebuild it with a plain CREATE INDEX.
CREATE INDEX IF NOT EXISTS idx_products_feed_country ON products (country)
  WHERE in_stock AND image_url IS NOT NULL AND current_list_price > current_price;

-- ---------------------------------------------------------------------------
-- The feed cache (2026-10-10) — see lib/feed-cache.ts for the full story.
-- A cache-missed /api/deals took 26 s and /api/meta 13 s: the Turkish feed is
-- ~70k rows scattered one per heap page across a 1.8 GB table, on a disk that
-- runs at ~90% utilisation while the collector writes. The collector copies the
-- feed-eligible rows of each brand here right after writing it, and the API
-- reads this instead (`FROM feed_items AS products` — same column names).
--
-- `sizeless` / `avail_sizes` replace `variants`, the bulky column, with the two
-- facts the size filter and the size chips read.
CREATE TABLE IF NOT EXISTS feed_items (
  id                 INTEGER PRIMARY KEY,
  country            TEXT NOT NULL,
  brand              TEXT NOT NULL,
  currency           TEXT NOT NULL,
  name               TEXT NOT NULL,
  url                TEXT NOT NULL,
  image_url          TEXT,
  category           TEXT,
  product_type       TEXT,
  product_subtype    TEXT,
  gender             TEXT,
  group_key          TEXT,
  color_name         TEXT,
  color_families     TEXT[],
  current_price      INTEGER NOT NULL,
  current_list_price INTEGER,
  in_stock           BOOLEAN NOT NULL,
  last_seen          TIMESTAMPTZ NOT NULL,
  sizeless           BOOLEAN NOT NULL,
  avail_sizes        TEXT[],
  pct                INTEGER NOT NULL,
  gk                 TEXT COLLATE "C" NOT NULL,
  color_key          TEXT COLLATE "C" NOT NULL
);
-- The real brand behind a multi-brand store's product (lib/maker.ts, 2026-10-18).
ALTER TABLE products ADD COLUMN IF NOT EXISTS maker TEXT;
ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS maker TEXT;
CREATE INDEX IF NOT EXISTS idx_feed_items_country_brand ON feed_items (country, brand);

-- The search catalogue (2026-10-11, lib/feed-cache.ts CATALOGUE_MARKETS): the
-- feed_items row shape for EVERY live product of a market, on sale or not —
-- Stilist and full-price search read it instead of walking `products`.
-- INCLUDING INDEXES copies feed_items' primary key (and its country/brand
-- index), so the upsert's ON CONFLICT (id) works. No DO block: the migration
-- runner splits on semicolons.
CREATE TABLE IF NOT EXISTS catalogue_items (LIKE feed_items INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING INDEXES);
CREATE INDEX IF NOT EXISTS idx_catalogue_items_country_brand ON catalogue_items (country, brand);
CREATE INDEX IF NOT EXISTS idx_catalogue_items_shelf ON catalogue_items (country, product_type, product_subtype);
ALTER TABLE catalogue_items ADD COLUMN IF NOT EXISTS maker TEXT;
-- Search matches words in the folded name (lib/db.ts SQL_FOLD, regex `~`).
-- Since the 2026-10-19 full-catalogue switch (~760k TR rows) that was a full
-- scan, 3.6-5 s per uncached search; the trigram index brings it to ~1 s.
-- The expression must stay byte-identical to SQL_FOLD. Guarded because PGlite
-- (tests) has no pg_trgm; on the server it was built CONCURRENTLY, so this is a
-- no-op there. One line on purpose: the loaders split this file on ";\n".
DO $$ BEGIN CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE INDEX IF NOT EXISTS idx_catalogue_items_name_trgm ON catalogue_items USING gin (lower(translate(name, 'ÇĞİÖŞÜIÂÎÛçğıöşüâîû', 'cgiosuiaiucgiosuaiu')) gin_trgm_ops); EXCEPTION WHEN others THEN NULL; END $$;

-- The plain browse walks each brand's deals deepest cut first and checks each
-- row against its colour group (lib/db.ts mixedPage, 2026-10-23): ranking the
-- whole Turkish feed per request had reached 4-6 s. The type-led twin serves a
-- category page in the same order. Built CONCURRENTLY on the server first, so
-- these are no-ops there. After catalogue_items, whose LIKE … INCLUDING INDEXES
-- would otherwise copy them onto a table that never needs them.
CREATE INDEX IF NOT EXISTS idx_feed_items_brand_order ON feed_items (country, brand, pct DESC, current_price, id);
CREATE INDEX IF NOT EXISTS idx_feed_items_type_order ON feed_items (country, product_type, brand, pct DESC, current_price, id);
CREATE INDEX IF NOT EXISTS idx_feed_items_country_gk ON feed_items (country, gk);
-- The mixed feed's shelves (lib/db.ts shelvesFast): each brand's best deals of
-- one category in the shelf's own order — pct, then id, so a tie on pct does
-- not read the brand's whole 50%-off band to sort it.
CREATE INDEX IF NOT EXISTS idx_feed_items_shelf_order ON feed_items (country, product_type, brand, pct DESC, id);

-- Full-catalogue tallies (browse-all counts), per brand, rewritten by the same
-- refresh. /api/meta sums these instead of counting every in-stock product.
CREATE TABLE IF NOT EXISTS catalogue_counts (
  country         TEXT NOT NULL,
  brand           TEXT NOT NULL,
  product_type    TEXT,
  product_subtype TEXT,
  gender          TEXT,
  n               INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_catalogue_counts_country_brand ON catalogue_counts (country, brand);

-- When each brand×market was last copied. The API only trusts the cache for a
-- market whose newest refresh is recent (FEED_MAX_AGE_HOURS) and reads
-- products otherwise — so a stalled collector degrades to slow, never stale.
CREATE TABLE IF NOT EXISTS feed_refresh (
  country      TEXT NOT NULL,
  brand        TEXT NOT NULL,
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (country, brand)
);
-- When the brand last recorded a price_drop in this market. The brand rail's
-- "fresh drops" rings joined 24 h of events to products — ~9k random heap
-- reads, 5 s cold — to learn what the collector already knew at write time.
ALTER TABLE feed_refresh ADD COLUMN IF NOT EXISTS last_drop_at TIMESTAMPTZ;

-- ---------------------------------------------------------------------------
-- Quiet hours for pushes (2026-09-25).
--
-- The device's IANA time zone, sent by /api/push/sync. Nullable: a device that
-- never sent one keeps today's behaviour and is pushed at any hour.
ALTER TABLE push_devices ADD COLUMN IF NOT EXISTS tz TEXT;

-- Alerts held back from ONE device because it was night there (22:00-08:00
-- local). The event itself is marked sent as usual - everyone else got it -
-- and this row is what delivers it to the sleeping device after 08:00. A row
-- whose event is more than a day old by then is dropped, not sent.
CREATE TABLE IF NOT EXISTS push_held (
  event_id  INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  token     TEXT NOT NULL REFERENCES push_devices(token) ON DELETE CASCADE,
  held_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, token)
);

-- Bildirim tercihleri (2026-09-26): {drop, target, restock, minPct,
-- quietFrom, quietTo} as the app syncs them, so the collector can apply them
-- to BACKGROUND pushes too (the OS shows those without running app JS).
-- Nullable: a device that never sent prefs keeps today's behaviour exactly -
-- every kind, any size of drop, and the fixed 22:00-08:00 quiet hours.
-- quietFrom/quietTo ABSENT from the object means "never chosen" (still the
-- 22:00-08:00 default); present as null means "switched off" (never quiet).
ALTER TABLE push_devices ADD COLUMN IF NOT EXISTS prefs JSONB;

-- ---------------------------------------------------------------------------
-- Per-client rate limits for the API (lib/rate-limit.ts), fixed windows.
-- `client` is a salted hash of the caller's IP, never the address itself, and
-- rows are deleted a day after their window. lib/rate-limit.ts also creates
-- this on first use, because only the collector applies this file.
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket        TEXT NOT NULL,
  client        TEXT NOT NULL,
  window_start  TIMESTAMPTZ NOT NULL,
  hits          INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, client, window_start)
);
CREATE INDEX IF NOT EXISTS rate_limits_window_idx ON rate_limits (window_start);

-- Day-3 reminder (packages/collector/src/push-reminder.ts): set once the one reminder went out.
ALTER TABLE push_devices ADD COLUMN IF NOT EXISTS reminded_at TIMESTAMPTZ;

-- News pushes (packages/collector/src/push-news.ts, 2026-10-03): the evening
-- deal round-up, brand sale starts and dated sale reminders. One row per
-- (device, message); the latest sent_at per device is the 72h budget.
CREATE TABLE IF NOT EXISTS push_news (
  token   TEXT NOT NULL,
  key     TEXT NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (token, key)
);
CREATE INDEX IF NOT EXISTS push_news_token_sent_idx ON push_news (token, sent_at DESC);

-- Every push sent (packages/collector/src/push-log.ts, 2026-10-21), and when
-- the app reported it opened (app/api/push/opened). `nudge` = the app reaching
-- out unasked (round-up, sale, calendar, reminders, first-week series); those
-- share one budget: one per device per 48 h, backing off when ignored.
CREATE TABLE IF NOT EXISTS push_log (
  id         BIGSERIAL PRIMARY KEY,
  token      TEXT NOT NULL,
  kind       TEXT NOT NULL,
  nudge      BOOLEAN NOT NULL,
  key        TEXT,
  product_id BIGINT,
  sent_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  opened_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS push_log_token_sent_idx ON push_log (token, sent_at DESC);


-- A brand's sale started (packages/collector/src/brand-sales.ts, 2026-10-03):
-- one row per brand and country per 21 days; push-news.ts announces it to the
-- devices that track that brand.
CREATE TABLE IF NOT EXISTS brand_sales (
  brand      TEXT NOT NULL,
  country    TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  drops      INT NOT NULL,
  PRIMARY KEY (brand, country, started_at)
);

-- Anonymous app counts (app/api/ping, lib/ping.ts, 2026-10-03): installs,
-- opens and push opens per day, platform and version. No identifier, no IP —
-- a tally, so the people who decline analytics are counted too.
-- When the server first saw each store version live (lib/play-live.ts): the
-- force-update grace period counts from here, because Google Play's API says
-- what is live but not since when.
CREATE TABLE IF NOT EXISTS app_live_versions (
  platform   TEXT NOT NULL,
  version    TEXT NOT NULL,
  first_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, version)
);

CREATE TABLE IF NOT EXISTS app_pings (
  day      DATE NOT NULL,
  platform TEXT NOT NULL,
  event    TEXT NOT NULL,
  v        TEXT NOT NULL DEFAULT '',
  kind     TEXT NOT NULL DEFAULT '',
  n        INT NOT NULL DEFAULT 0,
  PRIMARY KEY (day, platform, event, v, kind)
);


-- ---------------------------------------------------------------------------
-- Events by product (2026-10-03). The product-level restock rule (push.ts)
-- looks up a product's sold_out / back_in_stock history per candidate event,
-- and production's events (~3.9M rows) had no index on product_id at all — each
-- lookup would have been a full scan.
--
-- Built on production by hand with CREATE INDEX CONCURRENTLY, so this line is
-- a no-op there. Never let a plain CREATE INDEX on events be the first to build
-- it on a live database: it blocks the collector's writes for the whole build.
CREATE INDEX IF NOT EXISTS idx_events_product_type_ts ON events (product_id, type, ts);

-- Crawler watchdog (2026-10-10): one row per brand per run, so a failing,
-- empty, shrinking or slow brand is visible at /api/health/collector and the
-- scheduled fixer agent can act on it. Small: ~40 rows per run, pruned at 30 days.
CREATE TABLE IF NOT EXISTS collector_runs (
  run_at    TIMESTAMPTZ NOT NULL,
  brand     TEXT NOT NULL,
  country   TEXT NOT NULL,
  products  INTEGER NOT NULL,
  events    INTEGER NOT NULL DEFAULT 0,
  fetch_ms  INTEGER,
  write_ms  INTEGER,
  error     TEXT,
  PRIMARY KEY (run_at, brand, country)
);
-- Watchdog data checks (2026-10-11): of `products`, how many were in stock and
-- how many reduced. NULL on rows older than this.
ALTER TABLE collector_runs ADD COLUMN IF NOT EXISTS in_stock INTEGER;
ALTER TABLE collector_runs ADD COLUMN IF NOT EXISTS discounted INTEGER;
CREATE INDEX IF NOT EXISTS idx_collector_runs_brand ON collector_runs (brand, country, run_at DESC);

-- Stilist alarms (2026-10-11, Premium: free 1, Premium unlimited). A saved
-- Stilist search tied to a push token; after each run the collector pushes
-- when a NEW product, a price drop or a restock matches it (stilist-alarms.ts).
-- `filters` is the assistant's validated filter object (lib/assistant.ts).
CREATE TABLE IF NOT EXISTS stilist_alarms (
  id                SERIAL PRIMARY KEY,
  token             TEXT NOT NULL,
  country           TEXT NOT NULL,
  lang              TEXT,
  filters           JSONB NOT NULL,
  summary           TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  checked_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_notified_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_stilist_alarms_token ON stilist_alarms (token);
-- Implicit = remembered from a search, not set by the user (lib/interests.ts):
-- new products only, one push per device per 48 h, expires after 14 days.
ALTER TABLE stilist_alarms ADD COLUMN IF NOT EXISTS implicit BOOLEAN NOT NULL DEFAULT false;
-- Until 2026-10-20 filters were written as a JSON string inside jsonb (double-encoded); unwrap them so jsonb operators work.
UPDATE stilist_alarms SET filters = (filters #>> '{}')::jsonb WHERE jsonb_typeof(filters) = 'string';

-- ---------------------------------------------------------------------------
-- AI product tags for the outfit engine (2026-10-19). One row per product,
-- written by scripts/tag-products.mjs (Gemini Flash-Lite, free AI Studio keys)
-- running on the main Hetzner box. `tags` is the model's JSON: category,
-- subtype, colours (hex), pattern, style, formality, season, material family,
-- weight, sheen, fit, length… `error` marks a photo that could not be read,
-- so the job does not retry it forever.
CREATE TABLE IF NOT EXISTS product_tags (
  product_id BIGINT PRIMARY KEY,
  tags       JSONB,
  model      TEXT NOT NULL,
  version    INT  NOT NULL DEFAULT 1,
  error      TEXT,
  tagged_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The search's material filter (2026-10-23, lib/materials.ts + materialClause
-- in lib/db.ts) asks the tagger by family: "which products are leather".
-- Without it every such question read all ~450k tag rows (0.5-0.8 s each).
-- Built on production by hand with CREATE INDEX CONCURRENTLY (the tagger writes
-- here all day), so this line is a no-op there.
CREATE INDEX IF NOT EXISTS idx_product_tags_material_family ON product_tags ((tags->>'material_family'));

-- ---------------------------------------------------------------------------
-- Dead product links (2026-10-20). Owner: "open on site" on a Calvin Klein bag
-- landed on tr.calvinklein.com/kadin — the shop had pulled the page while its
-- feed still listed the bag in stock. packages/collector/src/host/links.ts
-- re-checks product urls (tracked items first, then the feed, then the
-- catalogue) and records the answer here. A row hides its product from the
-- feed, search, shelves and Stilist (lib/feed-cache.ts `linkOk`) only when
-- `broken` — two checks in a row, at least 45 min apart, ended on 404/410 or
-- on a category/home page of the same shop — and only while products.url is
-- still the url that was checked, so a corrected url un-hides it by itself.
-- 403/429/timeouts are `unknown` and never hide anything. Never deletes.
CREATE TABLE IF NOT EXISTS product_link_checks (
  product_id   INTEGER PRIMARY KEY,
  url          TEXT NOT NULL,
  status       TEXT NOT NULL,
  http         INTEGER,
  final_url    TEXT,
  strikes      INTEGER NOT NULL DEFAULT 0,
  broken       BOOLEAN NOT NULL DEFAULT false,
  broken_since TIMESTAMPTZ,
  checked_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_product_link_checks_broken ON product_link_checks (product_id) WHERE broken;
CREATE INDEX IF NOT EXISTS idx_product_link_checks_checked ON product_link_checks (checked_at);
-- The product's photo, checked in the same pass (2026-10-21: shops delete
-- photos of pulled products — Decathlon SG answers 410). Same rule as the
-- link: `img_broken` after two 404/410 answers at least 45 min apart, and it
-- hides only while products.image_url is still `img_url`.
ALTER TABLE product_link_checks ADD COLUMN IF NOT EXISTS img_url TEXT;
ALTER TABLE product_link_checks ADD COLUMN IF NOT EXISTS img_status TEXT;
ALTER TABLE product_link_checks ADD COLUMN IF NOT EXISTS img_http INTEGER;
ALTER TABLE product_link_checks ADD COLUMN IF NOT EXISTS img_strikes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE product_link_checks ADD COLUMN IF NOT EXISTS img_broken BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE product_link_checks ADD COLUMN IF NOT EXISTS img_broken_since TIMESTAMPTZ;

-- Stilist looks judged by an AI stylist (2026-10-21, owner: "it must be much
-- smarter, like a real stylist"). scripts/stylist-judge.mjs on the main box
-- takes a product from stylist_judge_queue, asks the API for the rules'
-- candidate looks per occasion, and lets Gemini pick the one a senior stylist
-- would sign off on — or none. verdict 'none' = no look worth showing.
CREATE TABLE IF NOT EXISTS stylist_looks (
  product_id  BIGINT NOT NULL,
  occasion    TEXT   NOT NULL,
  verdict     TEXT   NOT NULL,
  item_ids    BIGINT[],
  roles       TEXT[],
  score       INT,
  headline_tr TEXT, headline_en TEXT, note_tr TEXT, note_en TEXT,
  model       TEXT,
  judged_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id, occasion)
);
CREATE TABLE IF NOT EXISTS stylist_judge_queue (product_id BIGINT PRIMARY KEY, queued_at TIMESTAMPTZ NOT NULL DEFAULT now());

-- Daily brand QA (2026-10-22, packages/collector/src/quality/run.ts on the
-- main box, modadrop-quality.timer). One row per brand × market per day: of
-- `sampled` random in-stock deals, how many links/photos proved broken, how
-- many prices differ from the shop's page, how many "was" prices the shop does
-- not show, how many the shop refused to show this box (blocked — never a
-- failure), how many were stale; and whether the app's brand page was empty
-- while the DB had deals. `samples` is the per-deal evidence, `reasons` the
-- verdict's plain words. Served by /api/health/quality; 30 days kept.
CREATE TABLE IF NOT EXISTS brand_qa (
  day            DATE    NOT NULL,
  brand          TEXT    NOT NULL,
  country        TEXT    NOT NULL,
  sampled        INTEGER NOT NULL,
  link_bad       INTEGER NOT NULL DEFAULT 0,
  img_bad        INTEGER NOT NULL DEFAULT 0,
  price_mismatch INTEGER NOT NULL DEFAULT 0,
  fake_discount  INTEGER NOT NULL DEFAULT 0,
  blocked        INTEGER NOT NULL DEFAULT 0,
  app_empty      BOOLEAN NOT NULL DEFAULT false,
  stale          INTEGER NOT NULL DEFAULT 0,
  app_items      INTEGER,
  db_deals       INTEGER NOT NULL DEFAULT 0,
  samples        JSONB   NOT NULL DEFAULT '[]',
  reasons        TEXT[]  NOT NULL DEFAULT '{}',
  verdict        TEXT    NOT NULL,
  checked_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (day, brand, country)
);

-- Search completions (2026-10-22, lib/search-terms.mjs): the 1–3 word phrases
-- product names are made of, per market, with how many names hold each.
-- Rewritten daily by scripts/search-terms.mjs on the main box
-- (modadrop-search-terms.timer), one market per transaction; read by
-- /api/suggest as a prefix range on the primary key. `folded` is "C" so a
-- prefix is a plain btree range. Nothing typed is ever stored here.
CREATE TABLE IF NOT EXISTS search_terms (
  country TEXT NOT NULL,
  folded  TEXT COLLATE "C" NOT NULL,
  term    TEXT NOT NULL,
  n       INTEGER NOT NULL,
  PRIMARY KEY (country, folded)
);

-- Influencerlar (owner, 2026-11-24): Turkish fashion influencers on top of the
-- Stilist tab. One public photo per influencer (re-hosted in public/inf/, the
-- post linked and credited), its style, and the pieces she wears as the
-- Pinterest-look detection (scripts/pinterest/pin_service.mjs --image: items
-- with boxes and crop vectors). /api/influencers lists them; the matching to
-- the shopper's market happens per request (lib/pinterest.ts pinLook).
-- Rows come from scripts/influencers/ (Instagram Business Discovery API).
-- `active` false hides one (removal on request).
CREATE TABLE IF NOT EXISTS influencers (
  handle      TEXT PRIMARY KEY,
  name        TEXT,
  followers   INTEGER NOT NULL DEFAULT 0,
  country     TEXT    NOT NULL DEFAULT 'TR',
  gender      TEXT    NOT NULL DEFAULT 'kadin',
  style       TEXT,
  note_tr     TEXT,
  photo       TEXT    NOT NULL,
  photo_w     INTEGER,
  photo_h     INTEGER,
  avatar      TEXT,
  post_url    TEXT,
  modest      BOOLEAN NOT NULL DEFAULT false,
  items       JSONB   NOT NULL DEFAULT '[]',
  rank        INTEGER NOT NULL DEFAULT 0,
  active      BOOLEAN NOT NULL DEFAULT true,
  followed_at TIMESTAMPTZ,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Her look per market, precomputed (scripts/influencers/looks.run.ts): matching
-- takes 5-13 s cold, too slow for a request. {"TR": PinLook, …}
ALTER TABLE influencers ADD COLUMN IF NOT EXISTS looks JSONB NOT NULL DEFAULT '{}';
ALTER TABLE influencers ADD COLUMN IF NOT EXISTS looks_at TIMESTAMPTZ;

-- Several looks per influencer (owner, 2026-11-24): her standout outfit photos,
-- n >= 1 (her main look, n 0, stays on the influencers row, which older apps read).
-- Same columns and pipeline as influencers; `looks` holds each look matched per market.
CREATE TABLE IF NOT EXISTS influencer_looks (
  handle    TEXT    NOT NULL REFERENCES influencers(handle) ON DELETE CASCADE,
  n         INTEGER NOT NULL,
  photo     TEXT    NOT NULL,
  photo_w   INTEGER,
  photo_h   INTEGER,
  post_url  TEXT,
  style     TEXT,
  note_tr   TEXT,
  modest    BOOLEAN NOT NULL DEFAULT false,
  items     JSONB   NOT NULL DEFAULT '[]',
  looks     JSONB   NOT NULL DEFAULT '{}',
  looks_at  TIMESTAMPTZ,
  active    BOOLEAN NOT NULL DEFAULT true,
  PRIMARY KEY (handle, n)
);
