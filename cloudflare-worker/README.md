# Fitness AI health relay

Private Cloudflare Worker that relays Health Auto Export data from Apple Health to Fitness AI.

Requires Node.js and a Cloudflare account. Run these commands from the `cloudflare-worker` directory.

## Deploy

1. **Sign in:** `npx wrangler login`
2. **Create storage:** `npx wrangler kv namespace create HEALTH_SYNC_KV`
   - If Wrangler offers to add the namespace to `wrangler.toml`, accept. Otherwise, copy the returned `id` into the existing `[[kv_namespaces]]` block as `id = "..."`. Keep only one `HEALTH_SYNC_KV` binding.
3. **Set a secret token:** run `openssl rand -hex 32` and save the result in your password manager. Then run `npx wrangler secret put SYNC_TOKEN` and paste that value. If Wrangler asks to create the Worker because it is not deployed yet, confirm.
4. **Deploy:** `npx wrangler deploy`. Copy the printed `https://fitness-ai-health-relay.<your-subdomain>.workers.dev` URL.

## Connect your iPhone

1. In Health Auto Export, open **Export → Automated → New Automation** and choose **REST API**.
   - URL: `https://fitness-ai-health-relay.<your-subdomain>.workers.dev/sync`
   - Method: `POST`
   - Format: `JSON` (Export Version 2)
   - HTTP Header: key `Authorization`, value `Bearer <your-token>`
   - Data Type: **Health Metrics**. Select the metrics you need and use daily or hourly grouping.
   - Save and enable the automation, then tap **Run Now**.
   - To include workouts, create a second **Workouts** automation with the same URL and header.
2. In Fitness AI, open **Settings → Integrations & Private Keys → Apple Health → Automatic Sync Relay**. Enter the Worker URL and the same token, then tap **Save & Test**.

## Behavior

- Fitness AI checks the relay on launch and when it returns to the foreground, at most once every five minutes, unless you tap **Sync Now**.
- The relay retains and combines recent uploads for up to 90 days because Health Auto Export sends metrics and workouts separately and may split exports into batches. Cloudflare KV can take up to a minute to make a new upload visible.
- The relay stores the uploaded health data in your Cloudflare KV namespace. Access requires the shared Bearer token. The Fitness AI app stores its copy of that token encrypted on the device.
- **Clear** in Fitness AI disconnects that device and keeps imported data. To delete relay data, send an authenticated `DELETE /sync` request with the same Authorization header.
- The default browser origin allowed by CORS is `https://militantsf.github.io`. Change `ALLOWED_ORIGIN` in `wrangler.toml` if you host the app elsewhere.
