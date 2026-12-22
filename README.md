# arcanum-installer

[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/arcanum-pos/arcanum-installer/badge)](https://scorecard.dev/viewer/?uri=github.com/arcanum-pos/arcanum-installer)

Installs [Arcanum](https://github.com/arcanum-pos) — kassa, customer
display, admin portal — on **your own** Cloudflare account, so your data
lives there and nowhere else. It deploys the five Arcanum Workers from a
published release ([arcanum-releases](https://github.com/arcanum-pos/arcanum-releases)),
creates their databases and storage, and generates every secret.

To install: sign in at **https://arcanum.kaboutersoft.be**, choose
**Eigen installatie** and paste a Cloudflare API token — the bootstrapper
puts this installer on your account and hands it over (below). That's the
only supported way to install it.

## From arcanum.kaboutersoft.be (bootstrapped)

1. Sign in at arcanum.kaboutersoft.be → **Eigen installatie**. No Cloudflare
   account yet? The page explains how to make one (free). **Maak een
   token** opens Cloudflare's token page with the permissions filled in;
   paste the token back.
2. In that one request the bootstrapper checks the token, picks the
   account (or asks which), registers its workers.dev subdomain if it has
   none, creates this installation's own OAuth client at
   `login.kaboutersoft.be`, uploads this installer (from the latest
   release) with its KV and two secrets, and sends you to
   `https://arcanum-installer.<subdomain>.workers.dev/handoff?code=…`. The
   token is never stored on kaboutersoft.be's side.
3. The handoff signs you in and shows a **recovery code once** — keep it.
   From then on you sign in with your account (`login.kaboutersoft.be`), or
   with the recovery code if that ever can't be reached.
4. One screen: **Installeren** (the latest release, everything else filled
   in). **Geavanceerd** has your own domain, your own login provider, the
   token, the admins and the installer's own address. When it's done:
   **Open je Arcanum** — which also moves the installer behind Arcanum
   (below).

### The contract with the bootstrapper

Two secrets on the Worker `<name>-installer` (plus its KV
`INSTALLER_STATE`, title `<name>-installer-INSTALLER_STATE`, reused when it
exists — `<name>` is the installation's, below):

- `INSTALLER_STATE_KEY` — random, set on the first upload and **never
  changed** (a re-run of the bootstrapper keeps it with `keep_bindings`):
  the root of the key that seals the state.
- `BOOTSTRAP_CONFIG` — JSON:

  ```json
  {
    "version": 1,
    "cloudflareToken": "…",
    "accountId": "…", "accountName": "…", "subdomain": "…",
    "login": { "issuer": "https://login.kaboutersoft.be", "clientId": "arc_…", "clientSecret": "…" },
    "owner": { "email": "…", "sub": "…" },
    "handoffCodeHash": "<hex SHA-256 of the code in the link>",
    "handoffExpiresAt": "<ISO time, 30 minutes after the upload>"
  }
  ```

  Optionally `"instance": { "kind": "single" | "admins" | "internal",
  "channel": "stable" | "dev" }` — only for the platform's own
  installations (the bootstrapper's platform admins). `kind` is the
  backend's `ORG_CREATION` (one org / the admins create several / the demo),
  `channel: "dev"` also offers development builds (`releases-dev.json`, next
  to `releases.json`). Kept in the installer's state, so every update and
  self-update keeps it; there's no setting for it in the installer itself.
  Absent: the installation keeps what it has (new: `single`, `stable`).

  Optionally `"instanceName": "wildferret"` — several installations can
  live on one Cloudflare account, each with its own Workers, databases and
  KV: the name starts every one of them (`wildferret-bff`,
  `wildferret-backend`, `wildferret-devices`, …; the bff's service bindings
  point at its own). Lower case letters, digits and hyphens, at most 20,
  starting with a letter. Taken only before anything exists; another name
  for an installation under way is refused (409). Absent: `arcanum`, the
  names every installation had before — releases still name their parts
  `arcanum-…`, and the installer maps those to the instance's names.

  `login` is `null` when the bootstrapper reuses the client this installer
  already has (it reads `state.bootstrap.login.clientId` from the KV). The
  client has the redirect URIs `https://<name>-bff.<sub>.workers.dev/callback`
  and `https://<name>-installer.<sub>.workers.dev/auth/callback`, logout URL
  `https://<name>-bff.<sub>.workers.dev`.

Paths: `GET /handoff?code=…` (the page, which posts the code to
`POST /api/handoff`), `GET /auth/login` → the provider → `GET /auth/callback`.

The first handoff imports the config into the state: the token sealed (as
"onthouden"), the client as Arcanum's login provider *and* as this page's
sign-in, the owner as admin. Then `BOOTSTRAP_CONFIG` is replaced by
`{"version":1,"imported":true}`, so the token only exists sealed in the
state. A code works once and until `handoffExpiresAt`. A later handoff (the
bootstrapper run again for the same account) refreshes the token, adds the
owner as admin and gives a new recovery code — it never replaces a login
provider the installer already has, nor anything installed.

Signing in with an account: authorization code + PKCE with the client
above; only addresses on the admin list, with `email_verified: true`.

## Behind Arcanum — by itself

Once Arcanum is installed, the installer lives at
`https://<arcanum>/installer/`: the bff forwards it for anyone signed in to
Arcanum whose address is on the admin list (with a shared key,
`INSTALLER_INTERNAL_KEY`). Nobody has to do anything for that:

1. **Linked when the bff is deployed.** The first bff of a release that can
   forward `/installer/*` gets a service binding to this installer and the
   key — on a fresh install, or with the next update of an older one.
2. **Its own address goes off on the first visit through Arcanum.**
   *Open je Arcanum* on the installer's own address goes to
   `/login?returnTo=/installer/?naar=console`: sign in, the installer (now
   through Arcanum) switches its own workers.dev address off
   (`POST /api/public-access/close`, refused unless the request came
   through Arcanum — that request is the proof it stays reachable), then
   on to the console. Afterwards *Open je Arcanum* simply opens the console,
   and any later visit through Arcanum closes the address again if
   something switched it back on (the bootstrapper run again). A
   self-update through Arcanum leaves it off.
3. **Geavanceerd → Toegang tot de installer** switches it back on
   (`POST /api/public-access/open`) — then visits through Arcanum leave it
   on, until the next *Open je Arcanum* (which always closes it, `closable`)
   or until it's switched off there again (through Arcanum).
4. **Aanmelding wijzigen** needs it (the test sign-in only works there):
   staging a change switches it on, and it stays on while a provider is
   staged or a switch stopped half way. Once applied (or cancelled), the
   next "Open je Arcanum" closes it again; undoing works through Arcanum.

With the own address off and Arcanum's sign-in broken, the way back in is
the bootstrapper: *Eigen installatie* again re-uploads this installer onto
its own address with a new handoff link (and recovery code).

## Updates — the installer first

Every release carries the installer (`manifest.installer` in
arcanum-releases). Updating to a release whose installer differs from the
running one (`INSTALLER_RELEASE`) starts with **"De installer zelf
bijwerken"**: the installer records the deployment that's live now, then
uploads the release's installer over itself — same Worker name, its own KV
(read from the Worker's settings), every secret it has re-sent unchanged.
The next step already runs on the new installer. If that upload fails,
nothing else runs and nothing changed: the old installer keeps running.
If the new installer doesn't start at all: Cloudflare dashboard → *Workers
& Pages* → *arcanum-installer* → *Deployments* → the previous version →
*Rollback*.

With your own domain (Geavanceerd) on a bootstrapped installation, the
step after the bff adds `https://<domain>/callback` and `https://<domain>`
to the installation's client at `login.kaboutersoft.be` (`PATCH
/clients/self`, with the client's own id and secret — the workers.dev
addresses keep working).

## Automatic updates

Always on for Cloudflare installations (INSTALLER_PLAN.md, "Automatic
updates"); there is no off switch, only **Uitstellen** (up to 14 days; when
it ends, updates resume and the owner gets a mail). `src/auto-update.ts`,
rules in `src/auto-update-rules.ts`.

- **Cron:** the installer sets its own Cron Trigger (`*/10 * * * *`, PUT
  `…/workers/scripts/<name>/schedules`) at the end of every install
  (`verify`) and in its own update. A tick only does the cheap checks; one
  with nothing to do reads the state and writes nothing to KV.
- **Runner:** a SQLite Durable Object of the installer itself
  (`AutoUpdateRunner`, binding `AUTO_UPDATE_RUNNER`, one instance). When an
  update may start, the tick chooses the release, marks it running and
  wakes the runner; each of its alarms runs **one** step (the same
  `driveStep` as the setup page, the state in KV under the same lock) and
  sets the next alarm right away - every step its own invocation, the
  whole update a minute or two. A "retry" (its own new code not live yet):
  15 s later. While it runs, a tick is its watchdog: it wakes it again
  when it hasn't taken over yet or no step went for 5 minutes. The runner
  is not in `wrangler.jsonc` / the release's descriptor (an older installer
  and the bootstrapper refuse a Durable Object there): the installer adds
  the binding to its own upload, and the migration creating the class only
  while the script has no tag yet (`installer-v1`, read with the script's
  `migration_tag`). Without it (the bootstrapper's upload, an installer from
  before): the tick runs one step per tick until its own update brings it.
  A step by hand on the page is refused while an automatic update runs.
- **When:** 03:00-06:00 in the installation's time zone (default
  Europe/Brussels, settable on the page); the newest release in
  `releases.json` that is 3 days past `released_at` (or `"urgent": true`);
  stable channel only (dev-channel installations: by hand). Before it
  starts: no open shift and no order/payment in the last hour, asked of the
  backend (`GET /internal/activity`, `X-Installer-Key` =
  `INSTALLER_INTERNAL_KEY`, which the installer gives every backend that
  declares it). No binding yet, or a backend answering 404: the window only.
  Once started it runs to the end.
- **Bindings:** its own update gives the installer `ARCANUM_BACKEND_SERVICE`
  and `ARCANUM_MAILER_SERVICE` (the installation's Workers by name).
- **Mails** (through the installation's mailer and `MAIL_CONFIG`, to the
  owner and the admin addresses): updated (can be switched off), failed,
  paused after a second failure, postponement over, 7 nights in a row
  without a quiet window. No mail set up: the page shows it only.
- **Failure:** stop, keep the steps; the next night tries once more; a
  second failure pauses until someone presses *Opnieuw proberen*.
- **Token not remembered:** no automatic updates; the page warns.
- `GET /api/auto-update` → `{ ok, reason?, postponedUntil?, lastUpdate?,
  platform, composeWaitingSince, … }` (reason: `token`, `schedule`,
  `composeTimer`, `paused`, `failed`, `postponed`, `channel`,
  `notInstalled`) - for the console through the bff;
  `POST /api/auto-update` `{ postponeDays | timeZone | updatedMail | resume }`.
- **Self-hosted** (Kubernetes, Docker, compose; `auto-update-local.ts`): no
  cron, no Durable Object - the Node installer runs a timer itself (every
  10 minutes, and 5 s after start) calling the same tick; a running update
  goes step after step in the same process (a "retry" waits 15 s, up to 60
  per step). After `installer:self` the old process stops and the new
  installer picks the update up at its first tick (not up within 30
  minutes: the update fails). The quiet check and the mails go over the
  network to `<instance>-backend:8080` / `<instance>-mailer:8080`; the
  backend gets `INSTALLER_INTERNAL_KEY` there too. Kubernetes: the chart's
  service account; Docker: the socket; no token involved.
- **Compose mode:** the installer can't start containers, so in the quiet
  window it writes compose.yaml (`compose:write`) and `compose:apply` waits
  for the host: a timer there runs `docker compose up -d` (or
  `COMPOSE_COMMAND`) every 10 minutes in the folder - a no-op when nothing
  changed. The page shows the cron line and a systemd service + timer, with
  the folder from `COMPOSE_HOST_DIR` (passed on to the installer's next
  container). Not applied after 1 hour: reason `composeTimer`; after 24
  hours one mail. The update stays running and completes when applied.

## Filling in a login provider

[docs/login-provider.md](docs/login-provider.md) explains the fields
(the primary client signs in in the browser — and with the QR code too,
unless an optional separate QR client is given) and what to set up at
Google, Keycloak, Microsoft and Auth0. The installer's login section links to it.

## Changing the login provider ("Aanmelding wijzigen")

Arcanum binds every membership to the `(issuer, sub)` of its first login,
so once Arcanum is installed another provider (or client) can't simply be
saved — `POST /api/login-provider` refuses it (409, `useLoginChange`); the
same provider and clients with a new secret or other scopes still saves
directly. Instead (`src/login-change.ts`):

1. **Klaarzetten** — the step 2 form, with the same live checks; kept as
   *staged*, nothing changes. The page lists the callback URLs to register
   at the new provider (for its browser client): the installer's
   `/auth/test-callback` and `/auth/callback`, and Arcanum's `/callback`.
2. **Test-aanmelding** — `GET /auth/test-login` (needs an installer session
   on the installer's own address) → the new provider (code + PKCE + nonce)
   → `/auth/test-callback`. Shows the e-mail, `sub` and `email_verified`
   that came back.
3. **Toepassen** (`POST /api/login-change/apply`, same session as the test,
   verified e-mail) — first a sealed snapshot of the login settings and every
   membership, then the backend re-deployed with the new `DEFAULT_IDP_*`,
   its `default` provider row cleared (re-seeds), and one `UPDATE`: the
   tester's memberships (by the installer session's e-mail or the new one)
   bound to the new `(issuer, sub)`, every other active membership back to
   `pending` by e-mail (role kept — it re-activates at that person's next
   login). Refused when the tester has no membership. Then this page's own
   sign-in moves to the new provider. A switch that stops half way is
   finished by applying again (the snapshot is kept, the writes are
   idempotent).
4. **Terugzetten** (`POST /api/login-change/undo`) for 7 days: the previous
   provider and every membership exactly as in the snapshot. Then the
   snapshot is dropped.

The recovery code works whatever the provider: sign in with it on the
installer's own address to undo when neither provider works. That's why
applying needs the installer's own address switched on.

## Languages

Dutch, French and English: the page follows the browser's language, or the
NL · FR · EN picker in its header (remembered in the browser as
`arcanum-installer-locale`, and carried as `?lang=`). The page holds only
its own language's texts and sends that language as `Accept-Language` on
every API call, so errors, step titles and step details come back in it
(the bff forwards the header at `/installer/*`). The texts are in
`src/messages/{nl,fr,en}.ts` — nl is the source; `test/messages.test.ts`
keeps the other two in step. Messages from Cloudflare or a login provider
are passed through untranslated, inside a translated sentence.

## Development

```sh
npm ci
npm test          # end-to-end against a fake Cloudflare API, a fake release and a fake login provider
npx wrangler dev  # needs a .dev.vars with INSTALLER_STATE_KEY and BOOTSTRAP_CONFIG (.dev.vars.example)
```

## E-mail (Geavanceerd)

The installation's mail account (`MAIL.md` in the arcanum folder): a
service (SMTP, Gmail API, Brevo, Resend, Cloudflare Email Service —
`src/mail.ts`) and its settings,
sealed in the installer's state and given to arcanum-backend as the secret
`MAIL_CONFIG` — right away when the installation exists (no new upload),
otherwise with the next install. Keys and passwords are never sent back to
the page; left empty, the saved one is kept. **Testmail sturen** asks
Arcanum itself (`POST /api/organizations/mail-test`, instance admins only,
at most 10 an hour) to send a real invitation through the live setting —
to yourself, or to the address you fill in (mail-tester.com's, to score
SPF/DKIM/DMARC and content) — so it only works with the installer opened
through Arcanum. Setting it removes the old hand-set
`DEFAULT_SMTP_*` secrets; switching it off removes `MAIL_CONFIG`.

**Cloudflare Email Service** (`"provider": "cloudflare"`) sends through
arcanum-mailer's own `send_email` binding (always uploaded; unused
otherwise). It's offered only when the account has a domain onboarded for
sending (Compute → Email Service → Email Sending, Workers Paid): the
installer lists the account's zones and each zone's
`/email/sending/subdomains`. That needs **Zone · Zone · Read**, **Zone ·
Zone Settings · Read** and **Account · Email Sending · Read** on the token — not in the token template; the page
says how to add them, like a custom domain's. The sender address must be on
one of the listed domains.

## License

Copyright (C) 2026 kaboutersoft.be

Arcanum is free software: you can redistribute it and/or modify it under the
terms of the GNU Affero General Public License as published by the Free
Software Foundation, either version 3 of the License, or (at your option) any
later version. It is distributed in the hope that it will be useful, but
WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE) for the full text.

In short: free to use, self-host, modify, host for others and charge for
hosting or support — but if you run a modified version for users over a
network, you must offer those users its source code (AGPL §13). The app's
"Broncode" link (the `SOURCE_URL` setting of arcanum-bff) is how an
installation points its users to that source.
