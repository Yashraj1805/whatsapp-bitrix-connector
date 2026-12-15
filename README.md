# WhatsApp–Bitrix connector

This Node.js service connects TSG's WhatsApp platform to the ACR, GT, and HH Bitrix24 portals. The WhatsApp platform owns lead creation. The connector finds the newest in-progress Bitrix lead that matches the conversation's phone number and maintains a transcript comment on its timeline. Set `PUBLIC_BASE_URL` to add an **Open Live Chat** link.

## Run locally

Use Node.js 22.9 or newer for the npm scripts. Copy `.env.example` to `.env`, fill in the credentials, and run `npm start`. The health endpoint is `GET /healthz`.

- Set the WhatsApp API base URL and per-company API key, WhatsApp webhook secret, and Bitrix inbound webhook URL. The Bitrix credential needs access to read leads and write timeline comments. Lead marker updates also require lead write access. The chat sidebar can resolve assignee names when the credential has access to `user.get`.
- Register `POST /webhooks/whatsapp-bitrix/<company>` for **Message Received**, **Session Message Sent**, and **Template Message Sent**. A delivery with an unmatched phone leaves Bitrix untouched.
- Register separate Bitrix `ONCRMLEADADD` and `ONCRMLEADUPDATE` bindings at `POST /webhooks/bitrix-stage/<company>` with their respective application tokens. The lead-add binding can catch up the transcript after the WhatsApp platform creates the lead. It is also the single trigger for the configured welcome. Lead updates can send a configured stage-entry template.
- Create the Bitrix lead fields `UF_CRM_WA_WELCOMED` and `UF_CRM_NURTURE_LAST_STAGE` for welcome and stage-entry bookkeeping where those workflows are enabled. Use a text field for the stage code. The welcome flag supports text `Y` and Bitrix boolean values.
- Set `ADMIN_PASSWORD` for the admin API, including lead chat reads and sends. Staff opening a link from Bitrix need this shared key. Restrict its distribution to staff authorized for all connected companies. Stage mappings and onboarding overrides are stored under `CONFIG_DIR`. Mount persistent storage there when your deployment filesystem is ephemeral.

## Message Desk

Open `/admin/dashboard` for the inbox, or open a linked conversation from Bitrix. Select an approved template and type variable values directly into the message preview. Repeated placeholders share one value. The same editor is available from **New message**. If the workspace offers multiple languages, the picker shows the language next to the template name.

Use **Templates** to preview messages and configure welcome, stage-entry, nudge, and final templates. Automatic sends can fill customer-name placeholders (`{{1}}`, `{{name}}`, `{{customer_name}}`, or `{{first_name}}`). Templates that require other information are available for manual sending.

## Backfill and follow-ups

- `npm run backfill -- --company=HH` syncs transcripts to existing in-progress leads for the first 50 conversations. Use `--limit=<number>` or `--all --yes`. Unmatched conversations are skipped. The backfill issues no lead creates, lead updates, or WhatsApp sends.
- `npm run nurture -- --company=HH` previews follow-ups. Add `--send` to deliver them. The server also runs this automatically by default, every 20 minutes. Set `NURTURE_AUTOMATION_ENABLED=false` to pause the timer.
- The latest conversation message must be outbound and within the company's stale cutoff. A nudge waits from that last outbound message. A final waits from the nudge when both are configured, or from the later of the last outbound message and stage entry when only a final is configured.
- The connector serializes sends by company and normalized phone within a process. It remembers accepted sends in memory while waiting for Bitrix markers or WhatsApp history to catch up. Run a single active connector instance for automatic sending. A process restart after WhatsApp accepts a send but before the marker or history is visible can still leave the outcome ambiguous.

Run `npm test` for mocked WhatsApp and Bitrix integration checks.
