# vigil-sdk

Official Node.js SDK for [VIGIL](https://vigil.dev) — the developer observability platform.

## Install

```bash
npm install vigil-sdk
```

## Quick start

```js
const Vigil = require('vigil-sdk');

const vigil = new Vigil('vgl_live_your_api_key', {
  service: 'payment-api',   // default service name for all logs
});

// Send logs
vigil.log('info',  'Server started', { port: 3000 });
vigil.log('error', 'Payment failed', { orderId: 123, amount: 9900 });

// Convenience wrappers
vigil.debug('Debug message', { data });
vigil.info ('User created',  { userId });
vigil.warn ('Rate limit hit',{ ip });
vigil.error('DB timeout',    { query });

// Route a webhook event into a Relay channel
vigil.event('payments', 'payment.created', { amount: 9900, currency: 'usd' });
```

## ESM / TypeScript

```ts
import Vigil from 'vigil-sdk';

const vigil = new Vigil('vgl_live_...', { service: 'my-api' });
await vigil.error('Something broke', { stack: err.stack });
```

## Constructor options

| Option    | Type    | Default                    | Description                          |
|-----------|---------|----------------------------|--------------------------------------|
| `baseUrl` | string  | `https://api.vigil.dev`    | Override API base URL (for self-host)|
| `service` | string  | `'app'`                    | Default service name for all logs    |
| `silent`  | boolean | `false`                    | Suppress console errors on failure   |
| `timeout` | number  | `5000`                     | HTTP request timeout (ms)            |

## API

### `vigil.log(level, message, meta?, service?)`
Send a log entry. Level must be `'debug' | 'info' | 'warn' | 'error'`.

### `vigil.debug/info/warn/error(message, meta?, service?)`
Shorthand wrappers for each log level.

### `vigil.event(channelSlug, eventType, payload?)`
Fan out a webhook event into a Relay channel. Returns `{ eventId, deliveriesScheduled }`.

## Error handling

The SDK **never throws**. If a request fails (network error, invalid key, etc.) it logs to `console.error` unless `silent: true` is set. Your app will never crash because of the SDK.
