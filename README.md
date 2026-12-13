# Golden Tender

Golden Tender is an English-language tender research application for India. Visitors can search published notices, review their dates and requirements, follow the official source, and save tenders and searches. The issuing authority handles bid submission. Staff use a private workspace to enter and import tenders, manage publication, handle enquiries, and publish approved public content.

## Current progress and changes

| Date (IST) | Work completed |
| --- | --- |
| 10 Dec 2026 | Added local MongoDB Atlas and Brevo configuration, a shareable environment template, and Git ignore rules for secrets. |
| 11 Dec 2026 | Built the Express and EJS application, Tailwind interface, tender search and browsing, staff workflows, accounts, mail worker, and operational scripts. Added automated unit, MongoDB integration, and browser checks. |
| 11 Dec 2026 | Verified the Atlas connection with a read-only ping. Exercised the web, worker, index and seed commands with a disposable MongoDB replica set. Reviewed desktop and mobile screens and moved the official notice and save actions into the mobile deadline panel. Lint, the Tailwind build, all eight unit and integration tests, and the browser test passed. |
| 11 Dec 2026 | Added Google sign-in and registration, linked Google identities through account settings, created and verified an Atlas administrator, and redesigned the public, sign-in and account layouts. Rebuilt the mobile navigation as an in-flow disclosure with keyboard support. Verified the updated localhost preview and checked reflow from 320 to 1280 px. |
| 11 Dec 2026 | Added dedicated dashboards for super administrators, administrators, support staff and tender operators. Staff tools and settings use a private layout with a sidebar and mobile workspace menu. Verified role boundaries, all four dashboard views at desktop and mobile widths, and the existing Atlas super administrator login. |
| 11 Dec 2026 | Added staff creation, expiring activation links, role management, and suspension controls. Switched customer registration to email codes, enabled the verified Brevo sender, and added inline mail processing to web startup. Brevo accepted the sandbox send. |
| 11 Dec 2026 | Added a Categories workspace and connected it to tender entry and import validation. Added visible Edit, Delete, and Restore actions for tenders, directory entries, categories and enquiries. Verified 31 public and workspace routes, category selection in Chrome, and Trash recovery. |
| 11 Dec 2026 | Added Website Settings for branding, contact details, GSTIN, social profiles and maintenance mode. Connected company details to the public pages and workspace. Added collapsible filters to dashboard activity and workspace records. Verified updates across pages, logo handling, staff access during maintenance, filter pagination and mobile operation without JavaScript. |
| 11 Dec 2026 | Documented the same production configuration for all hosting platforms and added a database readiness check at `/healthz`. |
| 13 Dec 2026 | Added a fictional Pune rooftop solar tender and the Solar Energy (Demo) category to the local `golden_tender_demo` database. Verified the tender list, detail page and category page on localhost port `3000`. |
| 13 Dec 2026 | Provisioned a super administrator in the local demo database and verified sign-in and access to the super admin workspace on localhost port `3000`. |
| 13 Dec 2026 | Moved Find Tenders filters into a left sidebar that opens on desktop and collapses above the results on smaller screens. Added a View details link to each public tender row and verified the layout and navigation down to 320 px. |
| 13 Dec 2026 | Redesigned public tender cards to group the notice and issuing authority with the location and category. Grouped the closing date, status and details link in a separate section that stacks on phones. |
| 13 Dec 2026 | Aligned tender facts and the View details button on a shared grid with four columns on wide cards and two on narrow cards. Moved status beside the reference so it shares the header row. |

This file is the project guide and change log. Keep the table current when you change application behavior, infrastructure, or verification status.

## Local setup

Use Node.js 24 LTS, npm, and a MongoDB replica set. A local single-node replica set or an isolated Atlas development database supports the transactions used for imports, audit events, and mail jobs. The existing workspace `.env` has the supplied Atlas, Google and Brevo settings. Start with a fresh copy of `.env.example` on other machines.

```powershell
npm ci
if (!(Test-Path .env)) { Copy-Item .env.example .env }
node -e "console.log(require('node:crypto').randomBytes(48).toString('hex'))"
npm run build
npm run db:indexes
npm start
```

Put the generated value in `SESSION_SECRET` and configure the database before running the index command. Open [http://localhost:3000](http://localhost:3000). The web process starts the mail worker by default. If you set `MAIL_WORKER=external`, start `npm run worker` separately. `npm run dev` restarts the web process when server files change. Re-run the CSS build after changing styles or Tailwind class names.

| Variable | Use |
| --- | --- |
| `MONGODB_URI`, `MONGODB_DB_NAME` | MongoDB URI and selected database. Keep Atlas credentials out of source and logs. Limit the runtime principal to the application database. |
| `SESSION_SECRET` | Stable random value of at least 32 characters shared by the web process and worker. It signs sessions and unsubscribe links and protects stored mail tokens and staff authenticator secrets. A coordinated replacement invalidates sessions and links and requires staff MFA re-enrollment. |
| `APP_ORIGIN`, `PORT`, `TRUST_PROXY_HOPS` | Public website origin, listen port, and trusted reverse-proxy hops. Production requires an explicit HTTPS origin. The port defaults to `3000` and proxy trust defaults to `0`. |
| `NODE_ENV`, `ALLOW_INDEXING` | Production behavior and public search-engine indexing. Indexing requires both production mode and explicit enablement. |
| `SEARCH_MODE` | Use `text` with the MongoDB weighted text index for production. Use `regex` for an escaped, case-insensitive development fallback on small datasets. |
| `MAIL_TRANSPORT` | `local` writes private message files under `var/mail`. `brevo` uses the transactional API and is required in production. |
| `MAIL_WORKER` | `inline` runs mail delivery alongside the web server. Set `external` to run `npm run worker` separately. |
| `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME` | Server-only API credential, authenticated sender address, and display name. Replace the key shared during setup before sending live mail. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google OAuth web application credentials. Set both to show Google sign-in on login and registration. Keep the client secret on the server. |
| `CLAMSCAN_PATH` | Absolute path to ClamAV's `clamscan` executable with current signatures. Uploaded PDFs remain quarantined if the scanner is unconfigured or fails. [ClamAV scanning guide](https://docs.clamav.net/manual/Usage/Scanning.html) |

### Fictional development data

Point `MONGODB_URI` to a development instance and set `MONGODB_DB_NAME` to a name ending in `_demo`, such as `golden_tender_demo`. Then run `npm run db:seed`. Demo notices are visibly labelled. They use variable dates relative to the seed run and exclude clickable fictional official links. Production public queries, sitemaps, and alert jobs exclude them.

### First administrator

The configured Atlas database has a verified super administrator at `admin@goldentender.local`. The generated password is in the ignored local file `var/admin-credentials.txt`. Use the email and password form on `/login` to open `/super-admin`. Production still requires MFA.

Set `BOOTSTRAP_NAME`, `BOOTSTRAP_EMAIL` and `BOOTSTRAP_PASSWORD` privately in the environment. Use a unique password of at least 16 characters. Run `npm run staff:bootstrap`, then remove the bootstrap values from the environment. The command provisions one verified super administrator. In production, that account must enroll a TOTP authenticator at the first sign-in. A super administrator can change eligible verified accounts to support, operator or administrator in the account register. Changing or suspending an account invalidates its active sessions. Recover locked staff accounts through an authorized database operator and record the action in the operational audit trail.

### Google sign-in

The redirect URI is `APP_ORIGIN` followed by `/auth/google/callback`. Google accepted `http://localhost:3000/auth/google/callback` during the local setup check. Register the exact HTTPS callback for each deployed origin in the Google Cloud OAuth client. Rotate the client secret shared during setup before the deployment and restart the web process after changing it. Keep OAuth callback query strings out of proxy logs. [Google OpenID Connect setup](https://developers.google.com/identity/openid-connect/openid-connect)

Google registration creates an account from a verified Google identity. Existing email/password users sign in and select **Connect Google account** in Settings. Golden Tender stores Google's account identifier for future sign-ins. Exchange and ID tokens are used during the request and discarded. Deployment needs the unique Google account index from `npm run db:indexes`.

The integration suite tests callback state, PKCE, token claims, account creation and linking through a simulated provider. Google accepted the real localhost authorization redirect. A live account has yet to complete Google's consent step.

## Staff workflows

| Role | Dashboard | Main tools |
| --- | --- | --- |
| Super administrator | `/super-admin` | Staff access, role assignments, audit activity and administrative tools |
| Administrator | `/admin` | Tender publication, enquiries, customer accounts and public content |
| Tender operator | `/staff` | Draft tenders, imports and the tender directory |
| Support staff | `/staff` | Assigned requests, unassigned enquiries and support follow-up |

Staff sign-in opens the matching dashboard. On the admin or super admin dashboard, select **Create staff account** or **Create staff or admin**. An administrator can create and manage support staff and tender operators. A super administrator can also create and manage administrators and other super administrators. Use **Staff access** to change roles, replace pending activation links, suspend access, or reactivate accounts. Role and suspension changes invalidate existing sessions. The service protects the last active super administrator.

For a new staff account, copy the one-time activation link and give it privately to its intended recipient. It expires after 24 hours. The recipient chooses their own password and enrolls an authenticator at their first production sign-in. Existing verified accounts can receive roles through **Accounts**. The activation link is visible once when issued, and replacing it invalidates the previous link.

### Website settings

Administrators and super administrators can open **Website settings** in the management sidebar. The logo and website name update the public masthead, footer, browser metadata and staff workspace. Upload a static PNG, JPEG or WebP up to 2 MB. Company name, address, contact number, WhatsApp, email, GSTIN, support hours, directions and social profiles update the footer and the contact and callback pages from the same record. The enquiry detail page reads that record too.

Enable **Maintenance mode** to show a custom message and temporarily return HTTP 503 to public visitors. Staff retain access to sign-in and the workspace and can preview the public site while signed in. Turn maintenance mode off in the same settings form to restore public access.

### Dashboard filters

Open **Detailed filters** on tenders, enquiries, accounts, staff access, categories, directory entries, import history and review, public content, and audit history. The controls vary with the records, including dates, status, role, assignee, category, visibility or sort order where relevant. Filters apply on the server, carry across result pages, and preserve the current Trash view. Use **Filter dashboard activity** on a dashboard to choose a time window for its activity panels. Summary counts show current totals.

- Tender operators can create draft notices, edit and publish them, unpublish or archive them, manage directory entries, and review duplicate candidates. A material edit to a published tender asks for a public amendment note. Public visibility and publication status are independent. Directory names should match the names staff enter on notices.
- **Categories** is available to super admins, admins, tender operators and support staff. Add a category or a subcategory with its parent. Active entries appear in the tender form, and imports can use their exact names. Renaming a category updates existing tender assignments and preserves its browse URL. Deleting a category removes it from new selections and preserves existing tender assignments. Move or delete active subcategories before deleting their parent. Restore entries in **View trash**.
- Tender and enquiry registers show **Edit** and **Delete** beside each active record. Directory entries and categories have equivalent controls. Delete moves the record to **View trash** after confirmation. A restored tender returns as a draft and needs publication before it appears publicly. Uploaded documents and prior audit records are retained.
- Import CSV or XLSX from **Staff → Imports**. Download the template there. Use the exact column names, include `title`, `source`, `authority` and `officialUrl`, and supply up to 100 rows and 512 KB. XLSX reads the first sheet, checks the archive and bounds worker memory and processing time. Enter date-only values as `YYYY-MM-DD` or instants with an explicit UTC offset, and enter INR amounts with at most two decimal places. A reliable identity requires a stable source name and reference. A matching identity needs explicit correction approval. Unspecified correction columns retain their values, while supplied blank cells clear optional fields. Possible matches stay in review and rejected rows show errors. A repeated file returns its existing preview or result for the same operator. Imports and amendments commit transactionally.
- Official document URLs may be added as one label and URL per line. For uploaded documents, staff can attach private PDFs of up to 2 MB, scan them and separately release clean files. Upload, scan, release and withdrawal actions are audited. Public download checks the attachment's scan and release status and the notice's current public visibility. The CSV template contains static headers, and the import report is displayed as escaped HTML.
- Support staff can assign and resolve contact and callback requests. Administrators can review accounts and alert consent, suspend eligible accounts, review audits, and save drafts or publish approved content and policies.

## Email and account operations

Customer registration sends a six-digit verification code. The customer enters it and chooses their password on `/verify-code`. A code expires after 15 minutes and accepts at most five incorrect attempts. Resends are limited to one per minute per address. Password recovery uses a time-limited link. These jobs take priority over optional tender alerts. Optional alerts still require opt-in and support unsubscribing.

The worker polls the durable queue and scans for matching recent open notices every five minutes. It rechecks the recipient, preferences and notice before sending. Each recipient and notice pair has one alert job. Provider retries reuse the idempotency key within the provider window. The database records accepted, skipped or failed jobs. When switching from the local outbox to Brevo, request a fresh code to create a job for the live transport. Acceptance by Brevo does not confirm arrival in Gmail.

For local testing, inspect `var/mail` and open the verification or reset link from the private message file. Clear old local messages after testing. Use `MAIL_TRANSPORT=brevo` only when you intend to send mail. Configure the sender domain, publish the verification, DKIM and DMARC records supplied by Brevo, and verify SPF alignment for your sending setup. [Brevo domain setup](https://help.brevo.com/hc/en-us/articles/35337929909778-Set-up-your-domain-in-Brevo) · [Brevo retry idempotency](https://developers.brevo.com/docs/heterogenous-versions-batch-emails)

Passwords use Argon2id with 64 MiB, three passes and one lane. Account links use random single-use tokens, server-side hashes and atomic consumption. The web app uses shared MongoDB sessions and CSRF protection. If there are several web replicas, apply deployment-wide limits for account, enquiry and upload requests at the edge in addition to per-process limits.

## Deployment and recovery

### Production hosting

Build with Node.js 24 using `npm ci --include=dev && npm run build` and start with `npm start`. Set `NODE_ENV=production` and `APP_ORIGIN` to the public HTTPS origin, such as `https://tenders.example.org`. The process listens on `PORT` when the host supplies it, or `3000` by default.

Set `TRUST_PROXY_HOPS` to the actual number of trusted reverse proxies between clients and the app. Use `1` for a single trusted ingress and leave it at `0` when there is no trusted proxy. With proxy trust enabled, restrict direct access to the app and have the ingress sanitize forwarded headers so HTTPS detection and secure session cookies work correctly.

Supply `MONGODB_URI`, `MONGODB_DB_NAME`, `SESSION_SECRET`, `BREVO_API_KEY` and `BREVO_SENDER_EMAIL` in the runtime environment. Set both Google OAuth credentials if Google sign-in is enabled and register the deployed HTTPS callback as described above. The `.env` file is optional when the runtime injects these variables.

Use `GET /healthz` as the HTTP readiness check. It returns `200` when MongoDB responds and `503` when the database is unavailable. Readiness remains available during website maintenance mode.

- Build CSS in CI or before starting the production process. Deploy the web process and worker with the same origin, environment secrets and database. Run `npm run db:indexes` with the migration principal before accepting traffic. Test new indexes on a restored copy first when changing an index definition. Keep the runtime account restricted and audit access limited.
- Terminate TLS at the hosting ingress or your own reverse proxy and configure HTTP-to-HTTPS redirection there. Use request IDs to match generic error screens with server events. Keep HTTP access logs free of staff activation, verification, reset and unsubscribe path tokens. Track worker failures and queue age. Confirm restart and cancellation behavior before deployment.
- Configure encrypted Atlas backups or a restricted backup job. Restore into an isolated replica set before switching traffic. Check record counts, unique indexes, publication permissions, imports and mail queue state. Keep the worker stopped against a restored copy until outstanding jobs have been reconciled.
- Configure deletion and retention periods with the client. Accept access, export and deletion requests through support, verify the requester's identity, and use a restricted admin operator to export their user-owned records or delete eligible account data, sessions, saved searches, saved tenders and queued mail. Keep any legally required audit and operational records under the approved retention policy. The application records alert opt-in and the current delivery preference.

## Indexing and launch decisions

Public notices use stable URLs through edits and source corrections. Sitemap entries contain public, published, genuine notices and approved indexable pages. Faceted search, sorting, pagination, account and staff pages use `noindex`. Facets and pagination canonicalize to their search or browse landing page. Registered directory pages require at least three genuine published matches before indexing. Closed or expired published notices can remain discoverable for research with their recorded status. Unpublished, archived, deleted or restricted URLs return 404. Configure a permanent redirect at the proxy for an intentionally replaced public URL.

Before launch, confirm approved tender sources, collection permissions, expected record and email volume, fields for public and premium use, retention and support procedures, and final legal wording. Confirm commercial terms separately, including prices, gateway, recurring billing, GST invoices and refunds. This build starts with staff entry and import. Checkout and automated source ingestion require those approvals and specifications.

## Verification

```powershell
npm run lint
npm run build
npm test
npm run test:browser
npm audit
```

The test suite uses a temporary MongoDB replica set and application test users. The first run may need to download a MongoDB binary. Browser tests use installed Chrome, or the binary specified by `CHROME_PATH`, and save ignored review screenshots under `var/screens`. The browser checks cover 320, 768 and 1280 px, including keyboard menu use and mobile filtering with JavaScript disabled. The initial smoke run returned a 10.3 kB uncompressed demo homepage. The dependency audit reported zero known vulnerabilities and a credential-pattern scan found no keys in project files outside the ignored local environment.

Live Brevo delivery, the production proxy, restore drills and a deployed ClamAV scanner still need target-environment verification.
