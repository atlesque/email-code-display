# Email Code Display

Gmail and Outlook one-time access codes on an **Adafruit ESP32-S3 Reverse TFT Feather**. A personal Cloudflare Worker checks a connected inbox as soon as Gmail or Outlook reports new mail; the board polls for the latest code every five seconds. Press **D0** to dismiss it.

Production deployment: https://codes.atlesque.dev

## How it works

1. Connect one or more Gmail or Outlook mailboxes through OAuth with read-only mail permissions.
2. Gmail (through Pub/Sub) and Outlook (through a Microsoft Graph subscription) call the Worker when the inbox changes, and the Worker checks new inbox messages, starting at the moment each account was connected. A once-a-minute cron renews those subscriptions and checks any account without a live one. A five-minute lookback catches messages delayed between checks. It does not mark messages read.
3. Likely code messages go to the configured model through the Cloudflare AI binding. The model classifies the email; the Worker accepts only high-confidence codes that appear verbatim in the message. A strict explicitly-labelled code extractor handles AI outages.
4. Tokens and code payloads are encrypted using AES-256-GCM in D1. Message bodies are not stored; the activity log keeps encrypted subjects, senders and codes for seven days. D1 leases serialize inbox checks.
5. The board authenticates using its own key over verified HTTPS. It receives only a code, sender domain, provider, and remaining display time. Codes disappear five minutes after email arrival, including while offline.

This is a single-owner service, not a multi-tenant SaaS. The repo is public; the deployment's credentials and mailboxes are private.

## Development

Node 24+, npm, and a Cloudflare account:

```sh
npm ci
cp .dev.vars.example .dev.vars
# Generate unique a random device key and a base64-encoded 32-byte encryption key.
npm run types
npm run db:local
npm run dev
npm run check
npm test
```

The origin is configured to the production hostname. For local browser login and OAuth, change `PUBLIC_BASE_URL` to your local URL and register matching callback URLs. The control panel fails closed without a valid Cloudflare Access JWT; use an Access-protected development hostname and its application audience for browser testing. OAuth cookies are Secure.

Tests run in the Workers runtime and use local D1. Inference is mocked or excluded from tests, so tests do not submit real email to AI.

## Deploy your own instance

1. Change `account_id`, hostname routes, and `PUBLIC_BASE_URL` in `wrangler.jsonc`.
2. Run `npx wrangler d1 create email-code-display`, update the returned database ID, then `npm run db:remote`.
3. Configure the OAuth applications below. Set client IDs in `wrangler.jsonc` and secrets using `npx wrangler secret put GOOGLE_CLIENT_SECRET` / `MICROSOFT_CLIENT_SECRET`.
4. Set `DEVICE_TOKEN` and `ENCRYPTION_KEY` as Worker secrets. Keep the encryption key backed up securely; changing it makes existing tokens unreadable until mailboxes reconnect.
5. Create a self-hosted Cloudflare Access application for the whole hostname with a reusable Allow policy including only `alexander@atlesque.media`. Add a more specific application for `YOUR_HOST/api/device/*` with a reusable Bypass/Everyone policy; these endpoints still require `DEVICE_TOKEN`. Add the same Bypass application for `YOUR_HOST/hooks/*`; Gmail and Outlook push there, and each hook verifies its caller itself. Set `ACCESS_TEAM_DOMAIN` to your HTTPS Cloudflare Access team URL, `ACCESS_AUD` to the control-panel application audience, and `ACCESS_EMAIL` to the allowed owner in `wrangler.jsonc`. Keep Workers.dev and preview URLs disabled.
6. `npm run types && npm run check && npm test`, then `npm run deploy`.
7. Sign in to the control panel through Cloudflare Access, connect inboxes, and select **Send a display test**.

### Mail test

**Send test email** sends a real email with a random six-digit code through [Cloudflare Email Service](https://developers.cloudflare.com/email-service/) from `MAIL_TEST_FROM` to `MAIL_TEST_TO`. The control panel then requests an inbox check every 15 seconds and reports how long the code took to reach the display, or stops after three minutes. `MAIL_TEST_TO` must be a connected inbox.

The `MAIL_TEST` binding in `wrangler.jsonc` can send only from that sender to that recipient. Onboard the sender's domain once under **Compute → Email Service → Email Sending** in the Cloudflare dashboard; until then the test reports `E_SENDER_DOMAIN_NOT_AVAILABLE` or `E_SENDER_NOT_VERIFIED`.

### ntfy push (optional)

Each new code can also be published to an [ntfy](https://ntfy.sh) server: the code is the message body and `<sender domain> code` is the title. The feature is off unless `NTFY_URL` is set. Every value is a Worker secret, so nothing is committed:

| Secret                           | Required | Notes                                                                              |
| -------------------------------- | -------- | ---------------------------------------------------------------------------------- |
| `NTFY_URL`                       | yes      | Server base URL, e.g. `https://ntfy.example.com`. HTTPS only.                      |
| `NTFY_TOPIC`                     | no       | Defaults to `email-codes`.                                                         |
| `NTFY_TOKEN`                     | no       | Access token (`tk_...`), sent as a Bearer token. Takes precedence over a password. |
| `NTFY_USERNAME`, `NTFY_PASSWORD` | no       | Basic auth, used only when no token is set.                                        |

```sh
npx wrangler secret put NTFY_URL
npx wrangler secret put NTFY_TOKEN
npx wrangler secret put NTFY_TOPIC   # optional
```

Secrets take effect without a redeploy. For local development, put the same keys in `.dev.vars`. A failed push is logged as `ntfy_failed` with the HTTP status only and never blocks the display. Codes are published once, when first stored; ntfy keeps them according to the server's cache settings, not the five-minute display window.

### Inbox push

Outlook push needs no extra setup beyond the `/hooks/*` Access bypass: the Worker creates a Graph subscription for each Outlook account, renews it before it expires, and accepts only notifications carrying that subscription's random `clientState`.

Gmail push needs a Pub/Sub topic in the same Google Cloud project as the OAuth client. Until both values below are set, Gmail accounts are checked by the once-a-minute cron.

1. Enable the Cloud Pub/Sub API and create a topic, e.g. `gmail-codes`.
2. On the topic, grant `gmail-api-push@system.gserviceaccount.com` the **Pub/Sub Publisher** role.
3. Create a service account with no roles, e.g. `gmail-push`.
4. Create a **push** subscription on the topic with endpoint `https://YOUR_HOST/hooks/gmail`, **Enable authentication** with that service account, and audience `https://YOUR_HOST/hooks/gmail`.
5. Set the topic and service account:

```sh
npx wrangler secret put GMAIL_PUBSUB_TOPIC          # projects/PROJECT_ID/topics/gmail-codes
npx wrangler secret put GMAIL_PUSH_SERVICE_ACCOUNT  # gmail-push@PROJECT_ID.iam.gserviceaccount.com
```

The next cron run calls Gmail's `watch` for each Gmail account and renews it daily. `/hooks/gmail` accepts only a Google-signed token for that service account and audience. A failed subscription is logged as `push_renewal_failed` and retried after an hour; the cron keeps checking that account meanwhile.

### Gmail

Enable Gmail API in a dedicated Google Cloud project. Configure Google Auth Platform branding/audience and a **Web application** OAuth client. Register:

```
https://YOUR_HOST/oauth/callback/gmail
```

The app requests `https://www.googleapis.com/auth/gmail.readonly` with offline access and PKCE. Use a Google Workspace internal audience for mailboxes in your own organization, if available. For an external app in Testing, list the test users; Google refresh tokens then expire after seven days. Publishing to a broader audience can require Google's restricted-scope verification and security assessment. A public GitHub repository does not require making this personal OAuth app public.

### Outlook / Hotmail / Microsoft 365

Register a **Web** app in Microsoft Entra with personal Microsoft accounts and organization accounts enabled. Register:

```
https://YOUR_HOST/oauth/callback/outlook
```

Create a client secret and configure delegated `Mail.Read`, `User.Read`, and `offline_access` permissions. The flow uses PKCE and a server-side secret. `MICROSOFT_TENANT=common` supports personal and organization accounts; organizations may require administrator approval. Do not reuse credentials or mail tokens from an unrelated service.

### AI model

The default model is `AI_MODEL` in `wrangler.jsonc`, currently `@cf/google/gemma-4-26b-a4b-it`. **Change model** in the control panel lists the text models Cloudflare currently offers with their prices, cheapest first, and switches without a redeploy. Before a switch, the model must read a synthetic code email and reject a synthetic order email; otherwise the current model stays. The choice is stored in D1 and overrides `AI_MODEL`. Hosted models run directly through the Workers AI binding.

**Benchmark** scores a model on the 20 synthetic emails in `src/samples.json`, ten with a login code and ten without. The score, speed and mistakes are saved per model until the next run, and marked outdated when the samples or the prompt change. A run makes 20 model calls, billed as usual.

For optional Gemini support, first create an AI Gateway named `email-code-display` with logging and caching disabled, then set `AI_MODEL` to `google/gemini-2.5-flash-lite`, and don't choose a model in the control panel. Gemini requests disable logging and caching explicitly. Enable AI Gateway Unified Billing credits or a supported provider key in your Cloudflare account before switching. Without model access, only strict, explicitly labelled codes are extracted using rules.

Only messages with code-like candidates invoke the model; inputs are capped to 10,000 body characters.

### Activity and diagnostics

**Activity** lists every checked email for seven days, per inbox or for all of them: the code or the reason there is none, the model used, any AI, inbox or ntfy failure, and a link to the email. Subjects, senders and codes are encrypted in D1. When the model's last answer was a failure, such as a retired model or a timeout, a warning appears at the top of the control panel.

**Run diagnostics** tests the active model on two synthetic emails, reads each inbox's profile, and checks that the ntfy server is up. It does not publish to ntfy.

## Feather firmware

Board: **Adafruit Feather ESP32-S3 Reverse TFT** (`esp32:esp32:adafruit_feather_esp32s3_reversetft`). Display: ST7789, 240×135, using the board core's TFT pin constants. The board needs 2.4 GHz Wi-Fi and USB or battery power.

Install the ESP32 Arduino core and these libraries:

```sh
arduino-cli lib install 'Adafruit ST7735 and ST7789 Library' ArduinoJson
cp firmware/email_code_display/secrets.example.h firmware/email_code_display/secrets.h
# Fill in Wi-Fi settings, Worker URL, and DEVICE_TOKEN. This file is ignored by Git.
npm run firmware:compile
arduino-cli upload --fqbn esp32:esp32:adafruit_feather_esp32s3_reversetft --port YOUR_PORT firmware/email_code_display
```

TLS uses the ESP32 core's public certificate bundle; no insecure TLS bypass is used. NTP sets the clock before requests. Reconnection happens automatically. D0 clears the visible code immediately and requests server dismissal. If a dismissal request fails while offline, the current firmware suppresses that same code locally until it disappears from the server.

### Battery and response time

The firmware keeps its five-second polling interval after successful checks, with an immediate first check when Wi-Fi and the clock are ready. With inbox push, the Worker checks a mailbox within seconds of the provider reporting new mail; accounts without push are checked once a minute. Add provider, extraction, and network time. Once the Worker has a code, the board usually picks it up within five seconds plus request time. These are healthy-network estimates, not hard deadlines.

- Wi-Fi minimum modem sleep retains association; HTTP/1.1 reuses verified TLS connections when the server allows it. Responses are bounded to 4 KB and completely consumed before reuse.
- The certificate bundle is reattached before every fresh HTTPS connection. This is required by Arduino-ESP32 3.3.2, whose connection teardown clears the bundle callback, including during Wi-Fi reconnects. Failed request diagnostics log only HTTP/TLS status and parsing errors, never response bodies or codes.
- The CPU runs at 80 MHz between requests and 240 MHz during network work. Unused board LEDs and the NeoPixel power rail are disabled.
- The idle screen is dim and sleeps after 15 seconds. A new code wakes it automatically. Codes start at reduced brightness and dim further after 30 seconds; repeated polls do not reset that timer. D0 dismisses a visible code, or wakes an idle display and requests a check.
- Only the countdown area redraws each second. The main loop yields for 50 ms between checks.
- A tiny battery icon in the upper-right corner reads the onboard MAX17048 every 30 seconds. Its fill turns red at 20% or below. A dash means the gauge is unavailable (including older LC709203F boards); no charge estimate is invented. Battery updates do not wake the screen.
- Failed service requests back off to 60 seconds; Wi-Fi reconnect attempts back off to 120 seconds. Successful checks restore five-second polling. Pending dismissals retry while the board remains powered, and codes continue to expire locally during outages. Slow network calls can temporarily delay button handling and screen expiry until the call returns.

The stock Arduino core used here does not enable automatic CPU light sleep. Manually entering deep/light sleep between checks would disconnect Wi-Fi and add reconnect cost and latency, so this firmware uses connected modem sleep instead. See [Espressif power management](https://docs.espressif.com/projects/esp-idf/en/stable/esp32s3/api-reference/system/power_management.html) and [PWM backlight API](https://docs.espressif.com/projects/arduino-esp32/en/latest/api/ledc.html).

Run the host timing scenarios with `c++ -std=c++11 test/firmware_power.test.cpp -o /tmp/email-code-display-power-test && /tmp/email-code-display-power-test`, then compile the firmware as above. On the board, verify idle screen sleep, automatic code wake, dimming without repeated wakeups, D0 dismissal, reconnect recovery, and expiry during an outage. Measure current on battery power with USB disconnected, both before and after the change; battery runtime depends on capacity, signal strength, and code frequency and has not been measured here.

The TLS reconnect regression test runs with `c++ -std=c++11 -Itest/firmware_stubs test/firmware_tls.test.cpp -o /tmp/email-code-display-tls-test && /tmp/email-code-display-tls-test`. It models the installed core's lost certificate callback and checks the actual client adapter after stop, failed handshake, and reconnection, including the virtual overload HTTPClient uses.

On Macs with an incompatible bundled Arduino `ctags`, this sketch defines functions in dependency order. Compile with `--build-property tools.ctags.cmd.path=/usr/bin/true` to skip automatic prototype generation.

## Security and limits

- Cloudflare Access grants mailbox management only to the configured owner. The Worker verifies the signed JWT, issuer, application audience, expiry, and email before serving UI assets, management APIs, or OAuth routes. The device key can read/dismiss codes but cannot access OAuth credentials or connect mailboxes.
- OAuth state is random, encrypted, browser-bound, single-use, and expires after ten minutes. Cloudflare Access sessions expire after 24 hours; sign out through `/cdn-cgi/access/logout`.
- No email bodies, tokens, or actual codes are written to application logs. With ntfy configured, codes leave Cloudflare for that server. Model caching/logging are disabled per request.
- Recent inbox scans are capped at four pages of 50 messages per mailbox. Extremely busy inboxes may exceed this window. Gmail full messages larger than 2 MB are rejected for that check.
- OTP detection is best-effort. Email wording, unusual formats, ambiguous codes, or model failures can cause misses. Rules support English and Dutch explicitly labelled codes.
- The five-minute time window is display retention, not a claim about each provider's actual code validity.
- Disconnect removes local account tokens and codes. Revoke app grants through Google/Microsoft account settings to fully remove provider-side access.
- Expired ciphertext can persist in D1 backups according to Cloudflare retention; the device API never serves expired codes.

See [privacy details](public/privacy.html). Licensed under MIT.
