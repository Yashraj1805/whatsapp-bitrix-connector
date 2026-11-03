# whatsapp-bitrix-connector

Connects TSG's own WhatsApp platform (whatsapp.thesachdevgroup.com) to Bitrix24, independently of the TSG CRM:

- **New lead on first contact.** When a WhatsApp message comes in from a phone Bitrix doesn't already have an open Lead for, creates one (matched by phone via `crm.duplicate.findbycomm`).
- **Welcome template.** Sends an approved WhatsApp template to the customer the moment that new Lead is created (not on every message, and never during backfill).
- **Chat history in Bitrix.** After every inbound or outbound message, overwrites a configured Lead field with the full conversation transcript, so Bitrix always shows the complete WhatsApp chat.
- **One-time backfill.** `npm run backfill -- --company=HH` pushes every *existing* conversation into Bitrix the same way (find-or-create lead + write transcript), but never sends a template.

This service has no database of its own — Bitrix is the system of record. It does not read or write the TSG CRM's Supabase project.

## Setup

```
npm install   # no dependencies today, but future-proofs if any get added
cp .env.example .env
# fill in .env with real values (never commit it)
npm start
```

### Required `.env` values, per company you're enabling (GT / HH / ACR)

| Variable | Where it comes from |
|---|---|
| `WHATSAPP_API_KEY_<CODE>` | whatsapp.thesachdevgroup.com → Settings → API (per workspace) |
| `WHATSAPP_WEBHOOK_SECRET_<CODE>` | Shown when you add the webhook URL below in that platform's Settings → Webhooks |
| `BITRIX_WEBHOOK_URL_<CODE>` | Bitrix24 → Applications → Webhooks → Inbound webhook, with `crm` permission (lead read/write, `crm.duplicate.findbycomm`) |
| `BITRIX_CHAT_FIELD_<CODE>` | The `UF_CRM_*` field code on the Lead entity that holds the chat transcript (Bitrix Settings → CRM → Lead fields, or `crm.lead.fields`) |
| `BITRIX_WELCOME_TEMPLATE_<CODE>` | An approved template name from `GET /v1/templates`. Leave blank to skip sending (logged as a warning) |

### Register the webhook

In whatsapp.thesachdevgroup.com → Settings → Webhooks, add, per company:

```
POST https://<wherever-this-is-deployed>/webhooks/whatsapp-bitrix/gt
POST https://<wherever-this-is-deployed>/webhooks/whatsapp-bitrix/hh
POST https://<wherever-this-is-deployed>/webhooks/whatsapp-bitrix/acr
```

Subscribe each to **Message Received**, **Session Message Sent**, and **Template Message Sent**. Do **not** also subscribe to "New Contact Message" — the platform's own docs note it fires in addition to Message Received for the same first message, which would double-process it here.

## Things to verify before trusting this in production

1. **`GET /v1/conversations/:id/messages` response shape.** `formatTranscript()` in `src/whatsapp.mjs` reads defensively across likely field names (`body`/`text`, `direction`/`sender`/`from`, `created_at`/`timestamp`) because this was built without a confirmed sample response. Trigger one real message, check the Bitrix field it writes, and fix the field names there if anything looks blank or says "Unknown".
2. **`GET /v1/conversations` pagination.** The backfill script (`scripts/backfill.mjs`) currently only fetches one page. If your conversation list is paginated (a `next` cursor, same as the messages endpoint), extend `listConversations()` in `src/whatsapp.mjs` to loop the same way `listConversationMessages()` does, and update the backfill script's `fetchAllConversations()` to use it.
3. **Bitrix chat field type.** The transcript is written as plain text with `\n` line breaks. If the target field is Bitrix's single-line "string" type rather than "text"/"html", multi-line content may render oddly — worth a test write before enabling for real traffic.
4. **Welcome template content.** Make sure the template chosen in `BITRIX_WELCOME_TEMPLATE_<CODE>` doesn't need variables this connector doesn't supply (it currently sends with no `variables`).

## Deploying

Plain Node, zero dependencies — runs anywhere Node 20+ runs (a VPS, Railway, etc.). Start command: `npm start`. Health check: `GET /healthz`.
