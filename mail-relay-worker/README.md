# CloudMail Email Routing relay

This Cloudflare Email Worker forwards the original RFC 822/MIME message to the
self-hosted CloudMail HTTP endpoint. It does not use D1, KV, or R2.

## Configuration

- `INTERNAL_EMAIL_INGEST_URL` (required): full HTTPS URL ending in
  `/api/internal/email/ingest`.
- `INTERNAL_EMAIL_SECRET` (required secret): shared HMAC key. Configure the
  same value on the self-hosted CloudMail service.
- `INTERNAL_EMAIL_MAX_BYTES` (optional): maximum raw message size, default
  `26214400`.
- `INTERNAL_EMAIL_TIMEOUT_MS` (optional): upstream timeout, default `20000`.

The self-hosted service also accepts:

- `INTERNAL_EMAIL_MAX_SKEW_SECONDS` (optional): timestamp/replay window,
  default `300`.
- `INTERNAL_EMAIL_MAX_BYTES` (optional): server-side size limit.

## Signed protocol

`POST INTERNAL_EMAIL_INGEST_URL` uses `Content-Type: message/rfc822`; the request body
is the unmodified raw MIME message.

Headers:

- `X-CloudMail-Timestamp`: Unix timestamp in seconds.
- `X-CloudMail-Nonce`: random UUID used for replay detection.
- `X-CloudMail-From` / `X-CloudMail-To`: percent-encoded envelope addresses.
- `X-CloudMail-Signature`: `v1=<hex HMAC-SHA256>`.

The HMAC input is the UTF-8 prefix below followed immediately by the raw MIME
bytes:

```text
cloudmail-email-relay-v1\n
TIMESTAMP\n
NONCE\n
FROM\n
TO\n
RAW_MIME_BYTES
```

The server returns one of:

- `{"action":"accept"}`
- `{"action":"reject","reason":"..."}`
- `{"action":"forward","recipients":[{"to":"target@example.com"}]}`

Bind the deployed Worker to the required Email Routing rule after the
self-hosted endpoint is reachable and both sides use the same secret.
