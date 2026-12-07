# WhatsApp Gateway Comparison: Evolution API vs. WAHA (Intellekt Academy Phase 2)

## Summary Comparison

| Criterion | WAHA (WhatsApp HTTP API) | Evolution API | Official WhatsApp Business Cloud API |
|---|---|---|---|
| **Architecture** | Multi-engine (`GOWS` Go/WebSocket, `NOWEB`, `WEBJS` browser) | Node.js/TypeScript + Baileys (`WhatsApp Web` protocol) | Official Meta Graph API (REST) |
| **Hosting Footprint (Docker / Railway)** | **Low**: Single container; `GOWS`/`NOWEB` runs smoothly in ~1–2 GB RAM without Redis or dedicated DB | **Medium-High**: Typically needs Node API + PostgreSQL + Redis (~2–4 GB+ RAM) | **Zero self-hosted gateway**: Cloud-hosted by Meta |
| **Licensing & Software Cost** | **Free / Open-Source** (as of v2026.6.1, WAHA Plus features were merged into `devlikeapro/waha`) | **Free / Open-Source** (Apache 2.0 with branding/notice clauses) | Pay-per-conversation/template message fees to Meta |
| **PDF Attachments** | `POST /api/sendFile` (Base64 up to ~50 MB or URL) | `POST /message/sendMedia/{instance}` (Base64, URL, or S3/MinIO) | Upload media `/media` -> send `document` message |
| **Delivery Tracking (ACKs)** | HTTP webhook `message.ack` (`sent`, `delivered`, `read`, `failed`) | HTTP webhook `MESSAGES_UPDATE` + optional RabbitMQ/Redis/SQS | Official Graph webhooks (`sent`, `delivered`, `read`, `failed`) |
| **Reliability & Account Risk** | Unofficial WhatsApp Web session; requires warm-up & throttling to avoid disconnects/bans | Unofficial WhatsApp Web session; same ban risk + higher memory pressure on media spikes | **Highest reliability**, zero unofficial ban risk, requires Meta Business verification & template approval |

## Recommendation
1. **For Isolated Testing & Initial Phase 2 Pilot**: Evaluate **WAHA (`devlikeapro/waha` with `GOWS` engine)** because it deploys as a single lightweight container with lower Railway RAM cost and built-in PDF sending (`sendFile`) + `message.ack` webhooks.
2. **Adapter Pattern**: Workflows 2, 6, and 7 never call WAHA or Evolution API schemas directly inside business logic; they construct a canonical message envelope and pass it through the **WhatsApp Adapter** (`dry_run` | `waha` | `evolution` | `meta_cloud_api`), making a future move to the Official WhatsApp Business Cloud API straightforward.
3. **Development Safety**: `WHATSAPP_DRY_RUN=true` remains active by default until explicit approval and test/live account selection.
