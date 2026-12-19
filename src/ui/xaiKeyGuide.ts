/**
 * CL-41: Collapsible step-by-step xAI API key guide rendered on Onboarding Step 4
 * and Settings -> Integrations & Private Keys.
 */
export function renderXaiApiKeyGuide(): string {
  return [
    '<details class="xai-key-guide" style="margin-top:10px">',
    "  <summary>How to get your xAI API key</summary>",
    '  <ol style="margin:8px 0 4px 18px;line-height:1.5;font-size:0.9rem">',
    '    <li>Open <a href="https://console.x.ai" target="_blank" rel="noopener noreferrer">console.x.ai</a> and sign in (or create an xAI account).</li>',
    "    <li>Add a payment method / API credits under <strong>Billing</strong> so live Requests succeed.</li>",
    "    <li>Go to <strong>API Keys</strong> → <strong>Create API Key</strong>, give it a name (for example <em>Fitness AI</em>), and copy the key starting with <code>xai-</code>.</li>",
    "    <li>Paste the key into the field below and tap <strong>Save Key</strong>, then tap <strong>Test Connection</strong> to switch from Fixture mode to Live AI coaching.</li>",
    "  </ol>",
    '  <p style="font-size:0.82rem;opacity:0.85;margin-top:6px">Your key is encrypted on this device with WebCrypto AES-GCM and is never included in backups, exports, or debug logs.</p>',
    "</details>"
  ].join("\n");
}
