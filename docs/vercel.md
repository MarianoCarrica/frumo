# `frumo vercel` (prototype)

> **Unofficial. Not affiliated with or endorsed by Vercel Inc.** "Vercel" is used only to describe compatibility.
> Fixture-only prototype: no live mode, no Vercel API calls, no npm release.

## What it does

`frumo vercel` reads a **usage snapshot** (a small JSON file), prices each line at Vercel's public **Pro** list prices, and prints:

- an estimated monthly **run rate** per resource and a total;
- the **top cost drivers** (by project, resource and path);
- **no-regret savings** with dollar estimates, only where the snapshot's numbers back them;
- notes on anything it could not price (`unknown`) or where the included amount is unclear.

The same engine pattern runs `frumo` (PostHog) and `frumo sentry`. This prototype exists to show the pattern covers a second crowded bill.

## What it does not do

- **No live API.** It takes no token, reads no `VERCEL_TOKEN`, and calls nothing. Anything on the command line that looks like a token (`--token`, `--api-key`, `VERCEL_TOKEN=…`, `Bearer …`, a long opaque string) is refused with exit code `2`, and the value is never printed back.
- **No invoice.** Figures are list-price run rates. No tax, no enterprise contracts, no discounts, no Pro base fee, and no included amount or monthly credit that the price pages leave unclear.
- **Not official.** Prices are copied by hand from public pages on one date and will drift.

A live mode (reading usage from a Vercel account) would need **Mariano's OK** first. It is deliberately not in this draft.

## Run it

Not in any npm release yet. From a clone:

```sh
npm ci && npm run build
node dist/cli.js vercel demo                                  # fictional team "Northwind Apps"
node dist/cli.js vercel demo --json > vercel-report.json      # schema frumo.vercel.report/v0
node dist/cli.js vercel --from my-usage.json                  # your own snapshot
node dist/cli.js vercel --help
```

Options: `--json`, `--no-color` / `--color`, `-q`, `-h`.

## Snapshot schema (`frumo.vercel-snapshot/v0`)

Boring JSON. Type the numbers in from your team's Usage page.

```json
{
  "schema": "frumo.vercel-snapshot/v0",
  "source": { "fictional": false, "label": "November usage" },
  "team": { "name": "My team" },
  "plan": "pro",
  "region": "iad1",
  "period": { "days": 30, "start": "2026-11-01", "end": "2026-11-30" },
  "seats": { "paid": 4 },
  "usage": [
    { "resource": "fast_data_transfer", "units": 980, "unit": "GB", "project": "web" },
    { "resource": "function_invocations", "units": 42000000, "unit": "invocations", "project": "web", "path": "/api/*" },
    { "resource": "image_transformations", "units": 1350000, "unit": "transformations", "path": "/images/hero.jpg", "variants": 24 }
  ]
}
```

| Field | Meaning |
|---|---|
| `plan` | Only `"pro"` is supported. |
| `region` | Your main function region. Prices are always the iad1 "starting at" rates; any other region gets a note that it may cost more. |
| `period.days` | Days the usage covers (1–366). Scaled to a 30-day month. |
| `seats.paid` | Total paid (developer) seats. Pro includes 1; the rest are billed at $20 each. Viewer seats are free and not counted. |
| `usage[].resource` | One of the resources below. Any other name is accepted and priced as `unknown` (left out of the total). |
| `usage[].units`, `unit` | Usage over the period, in the unit below. A known resource with the wrong unit is rejected. |
| `usage[].project`, `path` | Optional. `path` lets frumo spot functions running on static files (`/_next/static/*`, `/images/*`, `*.css`, …). |
| `usage[].variants` | Optional, image transformations only: distinct output variants actually needed. Far more transformations than variants points to a cache-busting `src`. |

Unknown fields are dropped when the file is read.

## Prices (Pro, retrieved 2026-12-02)

Sources: <https://vercel.com/pricing>, <https://vercel.com/docs/pricing>, <https://vercel.com/docs/functions/usage-and-pricing>, <https://vercel.com/docs/pricing/regional-pricing>. Pinned in [`src/vercel/pricing.ts`](../src/vercel/pricing.ts).

Where prices vary by region, frumo uses the official **"starting at"** rate, which is the Washington, D.C. (**iad1**) rate. That is a floor, not a typical bill.

| Resource (`resource`, unit) | Price used | Included on Pro |
|---|---|---|
| Function invocations (`function_invocations`, invocations) | $0.60 / 1M | none ("Pro doesn't include allowances for … Invocations") |
| Active CPU (`active_cpu`, CPU-hours) | starting at (iad1) $0.128 / hour (to $0.221) | none |
| Provisioned Memory (`provisioned_memory`, GB-hours) | starting at (iad1) $0.0106 / GB-hr (to $0.0183) | none |
| Fast Data Transfer (`fast_data_transfer`, GB) | starting at (iad1) $0.15 / GB (to $0.35) | **unknown**: vercel.com/pricing says 1 TB, the pricing docs say "Flat Rate CDN". Not deducted, so the line is an upper bound. |
| Fast Origin Transfer (`fast_origin_transfer`, GB) | starting at (iad1) $0.06 / GB | unknown, not deducted |
| Image transformations (`image_transformations`, transformations) | starting at (iad1) $0.05 / 1K (range $0.05–$0.0812) | unknown, not deducted |
| Web Analytics events (`web_analytics_events`, events) | $0.03 / 1K | none |
| Speed Insights events (`speed_insights_events`, events) | $0.65 / 10K | unclear (a free 10K/team and a Plus add-on are both listed), not deducted |
| Build CPU minutes (`build_cpu_minutes`, CPU-minutes) | starting at $0.0035 / CPU minute (pricing docs; vercel.com/pricing lists Basic at $0.007 / minute) | unknown, not deducted |
| Edge Requests (`edge_requests`, requests) | **unknown** (not pinned) | — |
| Team seats | $20 / month per additional paid seat | 1 paid seat |

**Monthly Pro credit.** vercel.com/pricing says "Pro plans have a $20 included credit to use across resources". frumo does not subtract it, because which lines it offsets is not pinned here.

## Savings it can suggest

Only when the snapshot has the numbers:

1. **Functions on static paths** (no-regret): invocations and Active CPU on paths like `/_next/static/*` or `/images/*`. The usual fix is a narrower middleware `matcher`.
2. **Image cache-busting** (no-regret): transformations far above `variants` (more than 10×). Saving = (transformations − variants) at $0.05 / 1K.

Speed Insights is listed under "Also noticed" with its cost, not as a saving: usage data cannot show whether anyone reads it.

## Demo fixture

[`fixtures/vercel-demo-snapshot.json`](../fixtures/vercel-demo-snapshot.json) is a **fictional** team, "Northwind Apps", with invented projects (`nw-storefront`, `nw-marketing`) and invented usage for 30 days. It comes to about $574/mo at the prices above, led by Fast Data Transfer and function invocations, with $143/mo of no-regret savings.
