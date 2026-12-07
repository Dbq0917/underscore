# Quotation template cache — verification scripts

These scripts reproduce the activity-page quotation workload from the task:
one master template compiled for four agents, each with its own field names,
currency and thousands/decimal separators, over 40,000 quotations.

## What was implemented

- `modules/_templateCompiler.js` — the original `_.template` compiler, kept
  byte-for-byte equivalent in behaviour and exported as `compileTemplate` for
  uncached compilation and benchmark baselines.
- `modules/templateCache.js` — the bounded compilation index:
  - canonical, order-independent parameter keys (`stableKey` / `canonicalKey`;
    object keys are sorted recursively, so `{a:1,b:2}` and `{b:2,a:1}` match,
    including nested objects);
  - a hard capacity with true least-recently-used eviction (`TemplateCache`,
    `LRUCache`) and hit/miss/compile/eviction counters;
  - the template text is the outer Map key, so the long template source is
    never re-canonicalized per call;
  - the key also fingerprints the live global `_.templateSettings`, so changing
    delimiters or `variable` cannot reuse a stale compiled function;
  - failed compilations are never cached and keep their generated `source`.
- `modules/template.js` — `_.template` now goes through the process-wide
  `templateCache` singleton (`_.template.cache` exposes `stats()`, `clear()`,
  `configure({ max })`). The new exports `_.TemplateCache`, `_.LRUCache`,
  `_.stableKey`, `_.canonicalKey`, `_.compileTemplate`,
  `_.templateCacheStats`, `_.clearTemplateCache`,
  `_.configureTemplateCache` are available from the bundled builds.
- `template-cache-shared.mjs` (Node-only) — `SharedTemplateCache`, a disk
  tier shared by multiple processes: atomic artifact publication
  (temp file + rename), per-key exclusive locks with double-check and synchronous
  wait so concurrent processes compile each key only once cluster-wide,
  revival from the persisted compiled source, and a deterministic shared LRU
  index (`.lru-index.json` + lock) with a configurable disk cap.
- `test/template-cache.js` — QUnit coverage for reuse, order-independent
  keys, type/regex/date canonicalization, LRU eviction order, global settings
  invalidation, error non-caching and precompilation source.

## Run

```sh
npm test                 # lint + rebuild bundles + all QUnit tests (216)
npm run bench:quote       # 40k compile benchmark: baseline vs cached
npm run bench:quote:shared
                          # spawns 4 worker processes against one cache dir,
                          # then a warm second wave and a disk-LRU self-check
```

The benchmark scripts use the source ESM modules and only Node built-ins, so
they run without installing anything or rebuilding.

## Observed results (this container, Node 22, 16 cores)

`npm run bench:quote` (40,000 requests, four canonical agent sets):

| path | best time | per call |
| --- | --- | --- |
| raw compile every request (baseline) | ~0.33–0.36 s | ~8.3–8.9 µs |
| cached, stable agent parameter objects | ~0.022 s | ~0.56 µs |
| cached, every request a fresh object with shuffled key order | ~0.12–0.15 s | ~3–3.7 µs |

The baseline matches the brief's measured 0.31 s / 7.8 µs on the reference
machine. The cached stable path lands well under the 0.07 s target; even the
adversarial fresh-reordered-parameter case collapses to exactly four actual
compilations (`compiles: 4`, `hits: 39996`) and stays faster than the
baseline. Timings vary with host load; the script gates the stable path at
`BENCH_TARGET_MS` (default 90).

`npm run bench:quote:shared` runs four real OS processes concurrently:

- cold wave: cluster-wide `compiles = 4` (one per template+parameter identity),
  `diskHits = 12` (the three non-winning processes fetch each artifact),
  `memoryHits = 3984`;
- warm wave with four fresh processes on the populated directory:
  `compiles = 0`, `diskHits = 16`, `memoryHits = 3984`;
- disk LRU cap of 3 after five inserts keeps the three newest identities and
  evicts the two oldest.

The scenario data (agent profiles, master quotation template, money
formatting with per-agent currency/thousands separators) lives in
`benchmark/quote-scenario.mjs`.
