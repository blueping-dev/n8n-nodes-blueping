# n8n-nodes-blueping

Blueping gives each AI agent its own email inbox: an address that receives mail at once, sends and replies, and reads verification codes (OTP) and sign-in links for the agent. This package adds Blueping to [n8n](https://n8n.io).

- **Blueping** creates inboxes, sends and replies, reads mail and waits for a verification code. It works in any workflow and as a tool of the AI Agent node.
- **Blueping Trigger** starts a workflow when an email arrives.

[Installation](#installation) · [Credentials](#credentials) · [Operations](#operations) · [Trigger](#trigger) · [Examples](#examples) · [Details](#details) · [Development](#development)

## Installation

Follow n8n's [guide to installing community nodes](https://docs.n8n.io/integrations/community-nodes/installation/):

1. Open **Settings > Community Nodes** and click **Install**.
2. Enter `n8n-nodes-blueping`, confirm, and click **Install**.

On a self-hosted n8n with the command line, `npm install n8n-nodes-blueping` in `~/.n8n/nodes` does the same.

## Credentials

The nodes use one credential, **Blueping API**, holding an API key (`bp_live_...`).

1. Get a key in your [Blueping dashboard](https://blueping.dev/dashboard). An agent can also make its own: `POST https://blueping.dev/v1/signup` answers with an `api_key` and a first inbox, with no person needed.
2. In n8n, create a **Blueping API** credential and paste the key. Keep **Base URL** as `https://blueping.dev`.
3. Click **Test**: n8n calls `GET /v1/me/limits`, which answers for any working key.

## Operations

| Resource | Operation | What it does | API call |
| --- | --- | --- | --- |
| Inbox | Create | Creates an inbox, `username@blueping.dev`, that receives at once. Leave **Username** empty for a generated one. | `POST /v1/inboxes` |
| Inbox | Get Many | Lists the agent's inboxes, with a search on the address or display name. | `GET /v1/inboxes` |
| Message | Send | Sends a new email from an inbox, with CC, BCC, HTML and attachments. | `POST /v1/inboxes/{id}/messages` |
| Message | Reply | Answers an email in its thread, to its sender or to everyone with **Reply All**. | `POST /v1/messages/{id}/reply` |
| Message | Get | Reads one email whole: text, HTML, links, attachments, authentication and safety verdicts. | `GET /v1/messages/{id}` |
| Message | Get Many | Lists an inbox's email, newest first, with search, a thread, and **Since** for what arrived after a message. | `GET /v1/inboxes/{id}/messages` |
| Message | Wait for Code | Waits for the verification code or sign-in link of the next email, and returns it. | `GET /v1/inboxes/{id}/code` |

**Inbox** takes an inbox from the list, its ID (`inb_...`) or its address (`acme-support@blueping.dev`).

## Trigger

**Blueping Trigger** starts the workflow for each new email, in every inbox of the agent or in the one you pick.

- When the workflow is activated, the trigger subscribes its n8n webhook URL to the `email.received` event with `POST /v1/webhooks`. When it is deactivated, it removes the webhook with `DELETE /v1/webhooks/{id}`. The test URL and the production URL each get their own webhook.
- Each delivery carries a `Blueping-Signature` header. The trigger checks it with the webhook's own secret and refuses a delivery that doesn't match, or that was signed more than 5 minutes away from the server's clock.
- The item is the email as the API lists it: `id`, `thread_id`, `from`, `to`, `subject`, `extracted_text`, `codes`, `links`, `attachments`, `auth` and `safety`. Three fields are added: `inbox_address`, the address it reached; `code`, its first code; `link`, its first verify or sign-in link. **Message: Get** reads the whole text and HTML.
- Email that Blueping holds, because its sender failed authentication or it carries text aimed at an AI model, comes as a separate event, `email.held`, and never starts the workflow.
- Blueping delivers to public https addresses, as n8n Cloud gives. A self-hosted n8n needs a public https URL too, set with n8n's `WEBHOOK_URL`, for example through a tunnel.

## Examples

### Answer each new email

Import [`examples/answer-new-email.json`](examples/answer-new-email.json): **Blueping Trigger** followed by **Blueping**, **Message: Reply**, with `{{ $json.id }}` as **Message ID**.

### Sign up to a service and read the code

1. **Blueping**, **Inbox: Create**, with **Additional Fields > Client ID** set to a value of your own, so a retry returns the same inbox.
2. **HTTP Request** to the service's sign-up, with `{{ $json.address }}` as the email.
3. **Blueping**, **Message: Wait for Code**, on the same inbox, with **From** set to the service's domain. The item holds `code`, `link` and `auth.verdict`.
4. An **If** node on `{{ $json.found }}`: `false` means no code came in time, and `next_action` says what to do.

### Give the AI Agent an inbox

Add **Blueping** as a tool of the **AI Agent** node. The agent can then create an inbox, send, reply, read its mail and wait for a code. Name the inbox it should use in the agent's system message, by address.

## Details

- **To**, **CC** and **BCC** take one address or several, separated by commas. An address can carry a name: `Ana Ruiz <ana@example.com>`. An email goes to 10 addresses at most, the three fields together.
- **Attachments** takes the names of input binary fields, separated by commas, up to 10 MB of files in all.
- **Idempotency Key**: left empty, the node makes one per item and per run, so n8n's **Retry On Fail** never sends the same email twice. Set your own to make a send unique across runs.
- **When a Limit Is Met**: a send that meets a limit that passes with time, such as the plan's sends for the day, is accepted with `status: "queued"` and `sends_at`, and Blueping sends it by itself. **Refuse It** makes the node fail instead.
- **Wait for Code** waits up to 300 seconds, in calls of 60 seconds. A code that arrived in the 10 minutes before the step counts too. When nothing came in time, the item says `found: false`, with `reason: "no_code_yet"`, Blueping's `message` and its `next_action`. When the code came in held mail, `reason` is `code_held` and `message_id` names the email to check.
- **Get Many** leaves held email out unless **Include Held Email** is on. **Simplify** keeps ten fields: `id`, `thread_id`, `direction`, `from`, `subject`, `date`, `text`, `codes`, `links` and `auth_verdict`.
- When Blueping refuses a request, the node shows its message, then what to do next, the error code, a link to its documentation and the request ID.

The API reference is at [blueping.dev/docs/api](https://blueping.dev/docs/api), and the webhooks are described at [blueping.dev/docs/webhooks](https://blueping.dev/docs/webhooks).

## Compatibility

Built with `@n8n/node-cli` 0.56.4 against `n8n-workflow` 2.47.2. The package has no runtime dependencies.

## Development

```sh
npm install
npm run build
npm run lint
npm test
```

`npm test` builds the package, then runs both nodes and the credential against a local stand-in for the Blueping API, with no network. `npm run test:live` runs them against a real Blueping server: set `BLUEPING_LIVE_BASE` to its address, such as a local development server.

## License

[MIT](LICENSE)
