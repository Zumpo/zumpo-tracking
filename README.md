# @zumpo/tracking

First-party server-side tracking, Next.js App Router `/zt` proxy, and Conversions API (CAPI) event deduplication for [Zumpo](https://zumpo.io/conversions-api).

Route browser and server conversion events through your own domain with deterministic `eventId` deduplication across **Meta CAPI, Google Ads Enhanced Conversions, TikTok Events API, LinkedIn CAPI, Snapchat CAPI, Pinterest, and Reddit**.

- **Homepage:** [zumpo.io/conversions-api](https://zumpo.io/conversions-api)
- **Documentation:** [docs.zumpo.io](https://docs.zumpo.io)
- **Full Next.js Starter:** [Zumpo/nextjs-capi-starter](https://github.com/Zumpo/nextjs-capi-starter)

## Installation

```bash
npm install @zumpo/tracking
```

Requires Node.js >= 22. `next` (>= 13) and `react` (>= 18) are optional peer dependencies.

## Environment Variables

Set your Zumpo API key (`sk_...`) from your [Zumpo dashboard](https://zumpo.io) in server-only environment variables:

```bash
ZUMPO_API_KEY=sk_your_api_key
ZUMPO_PROFILE_ID=your_profile_id
```

> **Free tier:** Your first 2 connected accounts are free permanently (no credit card required). Live X (Twitter) publishing is billed separately.

## Quick Start: First-Party `/zt` Proxy Route Handler

### 1. Mount `app/zt/route.ts`

```ts
import { createZumpoTrackingHandler } from '@zumpo/tracking/next';

export const { POST, GET } = createZumpoTrackingHandler({
  // Defaults to process.env.ZUMPO_API_KEY
  apiKey: process.env.ZUMPO_API_KEY,
  allowedOrigins: ['https://example.com'],
});
```

- `GET /zt` returns `200 { "ok": true, "proxy": "zumpo-tracking" }` with `Cache-Control: no-store`.
- `POST /zt` enforces a 64 KiB streaming body cap (`413`), validates `eventName` (`400`), checks `allowedOrigins` (`403`), mints/refreshes the first-party `_zmp_id` cookie (`365d Max-Age, Path=/, SameSite=Lax, Secure`), enriches with server-observed IP, User-Agent, and click IDs (`_fbp`, `_fbc`, `_ttp`, `gclid`, `fbclid`, `ttclid`), forwards to `{apiBaseUrl}/v1/events` with `Authorization: Bearer {apiKey}`, and masks upstream errors (`502`) so your API key is never exposed to browsers.

### 2. Embed the First-Party Script in `app/layout.tsx`

```tsx
import { getZumpoTrackingScriptProps } from '@zumpo/tracking/next';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <script {...getZumpoTrackingScriptProps({ proxyPath: '/zt' })} />
      </head>
      <body>{children}</body>
    </html>
  );
}
```

### 3. Deduplicate Browser + Server Events

```ts
// Client: window.zumpoTrack returns a deterministic evt_<24-hex> eventId
const eventId = window.zumpoTrack('Purchase', {
  value: 149.0,
  currency: 'USD',
  customData: { plan: 'pro' },
});
```

```ts
// Server (Next.js Route Handler)
import { trackFromNextRequest } from '@zumpo/tracking/next';

export async function POST(request: Request) {
  const { eventId, email } = await request.json();

  await trackFromNextRequest(request, {
    eventName: 'Purchase',
    eventId,
    value: 149.0,
    currency: 'USD',
    user: { email },
  });

  return Response.json({ ok: true });
}
```

## Site Tag & Catch-All Proxy (`@zumpo/tracking/next/proxy`)

### Load the Hosted Tag in Next.js App Router

```tsx
// app/layout.tsx
import { ZumpoTracking } from '@zumpo/tracking/next';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
        <ZumpoTracking siteKey={process.env.NEXT_PUBLIC_ZUMPO_SITE_KEY!} proxyPath="/zt" />
      </body>
    </html>
  );
}
```

### Serve First-Party Through Your Own Domain

```ts
// app/zt/[...path]/route.ts
export { GET, POST } from '@zumpo/tracking/next/proxy';
```

The catch-all proxy serves `/zt/z.js` and `/zt/e` from your own origin, strips application session/auth cookies (forwarding only allowlisted ad/collector cookies), enforces a 16 KiB streaming cap on `/e`, and supports Web Crypto HMAC-SHA256 `Zumpo-Forwarded` signing on both Node.js and Edge Runtime.

## SDK-Backed Server Tracker (`@zumpo/tracking/next/server`)

```ts
import { zumpo } from '@zumpo/tracking/next/server';

await zumpo.track({
  eventName: 'Purchase',
  eventId,
  value: 49.9,
  currency: 'USD',
  user: { email: 'buyer@example.com' },
});
```

## Subpath Exports (Dual ESM + CJS)

| Entrypoint | Purpose |
| --- | --- |
| `@zumpo/tracking` | Core helpers (`track`, `createTrackingClient`, `createZumpoTrackingHandler`, `createZumpoProxy`, `extractTrackingContext`, `generateEventId`) |
| `@zumpo/tracking/next` | Next.js App Router helpers (`ZumpoTracking`, `ZumpoTrackingScript`, `getZumpoTrackingScriptProps`, `createZumpoTrackingHandler`, `trackFromNextRequest`) |
| `@zumpo/tracking/next/proxy` | Drop-in `GET` / `POST` catch-all proxy (`createZumpoProxy`, `filterSafeCookies`, `signZumpoForwardedHeader`) |
| `@zumpo/tracking/next/server` | SDK-backed server tracker (`zumpo`, `createZumpoServerTracker`, `extractClickIds`, `extractRequestUser`) |

## Development

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```

## License

MIT
