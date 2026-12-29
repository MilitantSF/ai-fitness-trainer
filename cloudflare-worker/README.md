# Fitness AI health relay

Live relay: https://fitness-ai-health-relay.militantsf.workers.dev

Health Auto Export endpoint: https://fitness-ai-health-relay.militantsf.workers.dev/sync

Fitness AI pre-fills this relay URL. Each person only needs to enter their own token.

Private Cloudflare Worker that relays Health Auto Export data from Apple Health to Fitness AI.

Requires Node.js and a Cloudflare account. Run these commands from the `cloudflare-worker` directory.

## Deploy

1. **Sign in:** `npx wrangler login`
2. **Create storage:** `npx wrangler kv namespace create HEALTH_SYNC_KV`
   - If Wrangler offers to add the namespace to `wrangler.toml`, accept. Otherwise, copy the returned `id` into the existing `[[kv_namespaces]]` block as `id = "..."`. Keep only one `HEALTH_SYNC_KV` binding.
3. **Set user tokens:** generate a different token for each person with `openssl rand -hex 32` and save each one in your password manager. Run `npx wrangler secret put SYNC_TOKENS` and paste a single-line JSON object:
   ```json
   {"primary":"<token-1>","partner":"<token-2>"}
   ```
   If Wrangler asks to create the Worker because it is not deployed yet, confirm.
4. **Deploy:** `npx wrangler deploy`. Copy the printed `https://fitness-ai-health-relay.<your-subdomain>.workers.dev` URL.

## Manage per-user tokens

Everyone uses the same Worker URL, but each person must have their own unique token. Never give the same token to two people.

`SYNC_TOKENS` accepts:

- A JSON object mapping labels to tokens (recommended): `{"primary":"<token-1>","partner":"<token-2>"}`
- A JSON array: `["<token-1>","<token-2>"]`
- A comma-separated or newline-separated list: `<token-1>,<token-2>`

The original single `SYNC_TOKEN` secret still works. If both secrets are set, tokens from both are accepted. Empty entries are ignored. Invalid JSON or two user labels with the same token disables authenticated access until the configuration is fixed.

Cloudflare secrets are write-only, so keep the complete list in your password manager. **Setting `SYNC_TOKENS` replaces the entire secret**; always include every user who should retain access.

- **Add a user:** generate a new token, add a new label and token to the saved JSON, run `npx wrangler secret put SYNC_TOKENS`, and privately give that person their token.
- **Revoke a user:** if you want to erase their relay data, delete it with `DELETE /sync` using their token first. Then remove their entry and update `SYNC_TOKENS`. If their token is also stored in legacy `SYNC_TOKEN`, remove or change that secret too (`npx wrangler secret delete SYNC_TOKEN`).
- **Rotate a user's token:**
  1. Delete the old relay data first if you no longer need it there.
  2. Generate a new token, replace that user's token in the saved JSON, and run `npx wrangler secret put SYNC_TOKENS`.
  3. Update the new token in that person's Health Auto Export automations. In Fitness AI, tap **Clear**, enter the Worker URL and new token, and tap **Save & Test**.
  4. Run the Health Auto Export automations again, using Manual Upload if earlier data needs to be resent.

Each user's storage is derived from a SHA-256 hash of their token. A new token therefore starts with an empty relay space; data already imported into Fitness AI remains on the phone.

### Upgrading from the single-user relay

Previous versions stored uploads under the shared KV keys `latest` and `meta`. Those keys are no longer read because their contents cannot safely be assigned to one person. If you deployed the earlier version, deploy this version and rerun each person's exports. Afterward, delete the old `latest` and `meta` keys from the `HEALTH_SYNC_KV` namespace in Cloudflare.

## Connect each iPhone

Each person follows these steps with the same Worker URL and only their own token.

1. In Health Auto Export, open **Export → Automated → New Automation** and choose **REST API**.
   - URL: `https://fitness-ai-health-relay.<your-subdomain>.workers.dev/sync`
   - Method: `POST`
   - Format: `JSON` (Export Version 2)
   - HTTP Header: key `Authorization`, value `Bearer <your-token>`
   - Data Type: **Health Metrics**. Select the metrics you need and use daily or hourly grouping.
   - Save and enable the automation, then tap **Run Now**.
   - To include workouts, create a second **Workouts** automation with the same URL and header.
2. In Fitness AI, open **Settings → Integrations & Private Keys → Apple Health → Automatic Sync Relay**. The default Worker URL is already filled in. Enter the same token, then tap **Save & Test**.

## Behavior

- Fitness AI checks the relay on launch and when it returns to the foreground, at most once every five minutes, unless you tap **Sync Now**.
- The relay retains and combines each user's recent uploads separately for up to 90 days because Health Auto Export sends metrics and workouts separately and may split exports into batches. Cloudflare KV can take up to a minute to make a new upload visible.
- The relay stores the uploaded health data in your Cloudflare KV namespace. Access requires a configured user's Bearer token, which can read, write, and delete only that user's data. The Fitness AI app stores its copy of that token encrypted on the device.
- **Clear** in Fitness AI disconnects that device and keeps imported data. To delete relay data, send an authenticated `DELETE /sync` request with the same Authorization header.
- The default browser origin allowed by CORS is `https://militantsf.github.io`. Change `ALLOWED_ORIGIN` in `wrangler.toml` if you host the app elsewhere.
