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
| 13 Dec 2026 | Populated public search dropdowns from distinct values on visible published tenders. Options update after publication, archiving or deletion, and browse pages use their own scope. |
| 13 Dec 2026 | Moved the localhost demo database to a persistent replica set for category and audit transactions. Added a shared layout for 404, access-denied and server errors, and added a plain-text sitemap. |
| 13 Dec 2026 | Connected public state, city, category and authority pages to related notices and added a help hub. Added cached sitemaps, page metadata, dedicated error templates and configurable traffic limits backed by shared MongoDB in production. |
| 14 Dec 2026 | Added `npm run dev:demo` to start the persistent local replica and website together, and verified both local dashboard logins. |
| 17 Dec 2026 | Replaced public registration with a staff client-request workflow and added salesman accounts, activity dashboards, and client approval emails. |
| 17 Dec 2026 | Saved sign-in sessions before redirecting, routed signed-in users away from the sign-in page, and labeled public-header dashboard links by role. |
| 17 Dec 2026 | Added account details for administrators and permanent account deletion for super administrators after current-password confirmation. Deletion revokes access, clears saved items, and records an audit event. |
| 17 Dec 2026 | Added direct customer account creation from the account register for administrators and super administrators. New accounts can sign in immediately and receive a login email through the mail queue. |
| 17 Dec 2026 | Aligned account filters with account statuses, added role selection and a dedicated role editor, and refreshed the shared dashboard and workspace layouts for desktop and mobile. |
| 17 Dec 2026 | Consolidated account roles to Super Admin, Admin, Staff, Salesman and Customer. Startup migrates existing accounts in place and preserves their operational permissions. |
| 18 Dec 2026 | Added optional PDF, Word and photo uploads on tender creation and editing, downloadable released attachments, and Super Admin settings for file count and size limits. |
| 18 Dec 2026 | Added a website-wide two-factor requirement and independent account preferences for all roles, using the same authentication policy in development and production. |
| 18 Dec 2026 | Organized Website Settings into separate tabs and changed tender uploads to configurable MB/GB sizes with streamed GridFS storage and downloads. |
| 18 Dec 2026 | Added automatic malware scanner detection (ClamAV or Windows Defender), one-step scan and release, and public download buttons on local published demo tenders. |
| 18 Dec 2026 | Added automatically generated read-only dummy numbers and opaque, sequential public tender references. Original source references remain visible in the staff register, and existing tenders receive stable references on startup. |
| 18 Dec 2026 | Regenerated the public reference when an original tender reference changes and preserved the dummy number, sequence and previous public-reference lookups. |
| 18 Dec 2026 | Replaced hashed tender references with monthly serials in `MM-GT-NNNNNN` format. Serial allocation resets every month in IST and the public code stays fixed when the original reference changes. |
| 18 Dec 2026 | Simplified the tender editor, added a department register and manual category/subcategory suggestions derived from saved tenders, and updated category management. Restyled the homepage, tender results, public navigation, footer and workspaces with a consistent responsive procurement portal design. Policy links appear in the footer. |
| 18 Dec 2026 | Rebuilt the public and workspace layouts with the specified amber `#F5A000`, charcoal `#252525`, grey `#F2F3F5` and white `#FFFFFF` palette. The image-free homepage includes a search console with live department, category and state selectors, an organized tender register, and a light workspace navigation rail. |
| 18 Dec 2026 | Refined the image-free discovery portal after reviewing established tender services. Added a compact live search overview, bid values in notice listings, grouped search filters, a structured tender detail sheet with section navigation and document actions, and locally hosted Inter typography. |
| 18 Dec 2026 | Refined the homepage into a split search and live activity layout, with collapsible mobile filters, directory shortcuts and counts, a concise recent-tender register, and an expandable popular-listings panel. |
| 20 Dec 2026 | Added explicit enquiry View details actions and Super Admin feature-permission checkboxes for staff and administrators. Route access, dashboard content, navigation, invites and role changes respect custom access and preserve the role hierarchy. |
| 20 Dec 2026 | Feature access updates now preserve active staff and administrator sessions. Visible workspace pages refresh automatically to display current access, and server authorization uses current permissions on every request. |
| 20 Dec 2026 | Added employee attendance with sign-in, sign-out, observed website work intervals, online presence, monthly reports, and a Super Admin-controlled working-week and company holiday calendar. |
| 21 Dec 2026 | Completed the updated attendance interface with daily and monthly views, activity timelines, recorded workspace actions, configurable idle timeout, all-results daily totals, responsive employee reports and a weekday-aligned holiday calendar. |
| 21 Dec 2026 | Simplified attendance for employees and managers with a day-first overview, readable work and inactive periods, precise short-duration tracking, and fewer columns in the employee register. |
| 21 Dec 2026 | Attendance now follows visible website tabs automatically, marks presence offline after the configured away timeout, resumes on tab return, and updates employee and manager reports every five seconds without manual page reloads. |
| 21 Dec 2026 | Added reusable employee shifts, optional scheduled lunch breaks, dated company and employee assignments, and separate regular-work, overtime and excluded lunch calculations, including overnight shifts. |
| 21 Dec 2026 | Scheduled lunch has its own live attendance status and elapsed break time, regardless of website activity. The away timeout pauses during lunch. |
| 21 Dec 2026 | Added a Super Admin Storage page with MongoDB-reported disk capacity and remaining space, live Atlas usage with a configurable plan capacity when disk capacity is unavailable, database allocation and collection statistics, and audited password-confirmed record deletion, including tender files stored in GridFS. |
| 21 Dec 2026 | Unified the management feature registry with Configure access, workspace navigation and dashboard tools. Added grantable Storage overview, Shifts and lunch breaks, and Attendance settings permissions. |
| 21 Dec 2026 | Integrated Cloudinary authenticated media storage for tender attachments, website logos and wordmarks, shared branding versions, scanning, downloads and deletion. Added Cloudinary storage reporting and verified legacy media migration. |
| 23 Dec 2026 | Added independent staff and admin access controls for the dashboard Pricing & packages page and standardized callback action labels to Request free callback. |
| 23 Dec 2026 | Restored the latest pricing permission registration and reconciled stale navigation and callback labels after local file edits caused a startup error. |
| 23 Dec 2026 | Extended the attendance away timeout to selectable minutes, hours and days. Switching tabs or applications starts the presence grace period while the recorded work interval closes separately. |
| 23 Dec 2026 | Added periodic browser-window focus verification so switching to another application stops attendance heartbeats even when the browser omits a blur event. |
| 23 Dec 2026 | Applied the configured away timeout to attendance timelines and work totals. Brief departures are merged into work periods, longer gaps count as inactive only after the timeout, and scheduled lunch pauses the countdown. |
| 23 Dec 2026 | Added optional per-package GST treatment and custom percentages to the pricing editor, highlighted GST on public and staff pricing cards and feature lists, and preserved the selected GST information in client requests. |
| 23 Dec 2026 | Added coordinated gradients using the configured theme colors across public page heroes, tender cards and details, testimonials, pricing, service and support cards. |
| 23 Dec 2026 | Replaced the public gradients with cleaner white and neutral-gray defaults. Added a Super Admin Gradients settings tab with independent surface controls, linear and radial styles, solid colors, start and end colors, direction sliders, live previews, and reset actions. |
| 23 Dec 2026 | Moved the web server port to environment configuration and derived the local website origin from it when no explicit origin is configured. |
| 23 Dec 2026 | Audited website and deployment URLs. Required an explicit configured website origin and database name, moved demo network settings and optional MongoDB DNS override into the environment, added configurable Google verification files, and preserved trusted website origins in OAuth, staff invitations and client welcome emails. |
| 23 Dec 2026 | Fixed abandoned import-slot reservations after server interruptions. Imports now release the shared slot before returning the preview or commit response, renew the shorter configurable lease during active work, and link back to imports if capacity is occupied. |
| 23 Dec 2026 | Captured the authenticated actor, request IP and User-Agent in audit events for completed imports and manual tender-document actions, using the shared audit-record helper. |
| 23 Dec 2026 | Added a root-level `app.js` hosting entry point that loads `.env` when present and delegates to the existing Express server. |
| 23 Dec 2026 | Made the root `app.js` the direct Express server startup file for hosting panels, retaining `src/server.js` as a compatibility entry point for existing commands. |
| 20 Dec 2026 | Added live homepage tender statistics from MongoDB, including open tenders, published notices and disclosed active INR values. Password recovery jobs preserve the trusted request origin across mail workers. |
| 20 Dec 2026 | Redesigned Contact Us, Request a Callback and enquiry confirmation pages. Retired public Browse pages and redirected legacy directory URLs to tender search with equivalent filters; updated public navigation, home discovery links, sitemap and LLM context. |
| 20 Dec 2026 | Rebuilt the Help and FAQ page with a responsive support-center layout, keyboard-accessible accordion, and contact actions while preserving the published help content. |
| 20 Dec 2026 | Added a responsive Services page with a Super Admin editor for page copy, add/edit/remove/reorder service cards, button destinations, contact section, and draft/publish workflow. Linked services from public navigation, homepage, footer and sitemap. |
| 20 Dec 2026 | Rebuilt the homepage with a spacious centered search hero, refined tender cards, live category and state browsing, an accessible workflow section and a responsive support call to action. |
| 19 Dec 2026 | Added named branding versions that preserve the uploaded logo, text PNG, website name, display mode and all responsive layout values. Admins can save drafts as versions and restore or delete saved versions. |
| 19 Dec 2026 | Added a separate transparent text PNG upload as an alternative to the typed website name, with independent responsive dimensions and live preview. |
| 19 Dec 2026 | Added live desktop/mobile logo previews, dimension and positioning sliders, unsaved upload previews, and corrected the search placeholder encoding. |
| 19 Dec 2026 | Added rotating two-word search hints and inline live autocomplete, independent desktop/mobile logo and name layout settings, and automatic release of validated photos and scanned clean documents on published tenders. |
| 19 Dec 2026 | Simplified the homepage around a centered search, live autocomplete based on visible tenders, three recent notices, and service guidance. Added an approved homepage testimonial editor under Public Content; the section only renders after real testimonials are published. |
| 19 Dec 2026 | Added hosting-independent Google Search Console HTML verification at the website root. Verification files are served directly from `public/` without a hardcoded hostname. |

This file is the project guide and change log. Keep the table current when you change application behavior, infrastructure, or verification status.

## Local setup

Use Node.js 24 LTS, npm, and a MongoDB replica set. A local single-node replica set or an isolated Atlas development database supports the transactions used for imports, audit events, and mail jobs. The existing workspace `.env` has the supplied Atlas, Google, Brevo and Cloudinary settings. Start with a fresh copy of `.env.example` on other machines.

```powershell
npm ci
if (!(Test-Path .env)) { Copy-Item .env.example .env }
node -e "console.log(require('node:crypto').randomBytes(48).toString('hex'))"
npm run build
npm run db:indexes
npm start
```

Put the generated value in `SESSION_SECRET` and configure the database before running the index command. Open the address set in `APP_ORIGIN`. The web process starts the mail worker by default. If you set `MAIL_WORKER=external`, start `npm run worker` separately. `npm run dev` restarts the web process when server files change. Restart after editing `.env` and re-run the CSS build after changing styles or Tailwind class names.

| Variable | Use |
| --- | --- |
| `MONGODB_URI`, `MONGODB_DB_NAME`, `MONGODB_DNS_SERVERS` | Required MongoDB URI and selected database, with an optional comma-separated DNS resolver IP list for SRV connections. Leave the resolver list blank to use system DNS. Keep Atlas credentials out of source and logs. |
| `CLOUDINARY_URL` | Server-only Cloudinary environment URL used by the web and worker for all new tender and branding media. |
| `SESSION_SECRET` | Stable random value of at least 32 characters shared by the web process and worker. It signs sessions and unsubscribe links and protects stored mail tokens and account authenticator secrets. A coordinated replacement invalidates sessions and links and requires authenticator re-enrollment. |
| `APP_ORIGIN`, `APP_ORIGIN_ALIASES`, `PORT`, `APP_BIND_HOST`, `TRUST_PROXY_HOPS` | Required canonical website origin, optional trusted alternate origins, web listen port, optional bind address and trusted reverse-proxy hops. Production requires HTTPS origins. Set the local URL and port together in `.env` or configure the production domain independently of the hosting platform's listen port. Proxy trust defaults to `0`. |
| `NODE_ENV`, `ALLOW_INDEXING` | Environment mode and search-engine indexing. Indexing is enabled unless `NODE_ENV=test`, `ALLOW_INDEXING=false`, or `STAGING_PASSWORD` is set. |
| `SEARCH_MODE` | Use `text` with the MongoDB weighted text index for production. Use `regex` for an escaped, case-insensitive development fallback on small datasets. |
| `MAIL_TRANSPORT` | `local` writes private message files under `var/mail`. `brevo` uses the transactional API and is required in production. |
| `MAIL_WORKER` | `inline` runs mail delivery alongside the web server. Set `external` to run `npm run worker` separately. |
| `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME` | Server-only API credential, authenticated sender address, and display name. Replace the key shared during setup before sending live mail. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google OAuth web application credentials. Set both to show Google sign-in on the sign-in page. Keep the client secret on the server. |
| `GOOGLE_SITE_VERIFICATION_FILE` | Optional exact Google Search Console HTML verification filename, served at the website root. |
| `CLAMSCAN_PATH` | Optional absolute path to ClamAV's `clamscan` executable with current signatures. On startup the web server also detects ClamAV on PATH or Microsoft Defender on Windows. Uploaded PDF and Word documents remain quarantined if scanning is unavailable or fails. [ClamAV scanning guide](https://docs.clamav.net/manual/Usage/Scanning.html) |

### Fictional development data

Point `MONGODB_URI` to a development instance and set `MONGODB_DB_NAME` to a name ending in `_demo`, such as `golden_tender_demo`. Then run `npm run db:seed`. Demo notices are visibly labelled. They use variable dates relative to the seed run and exclude clickable fictional official links. Production public queries, sitemaps, and alert jobs exclude them.

For the persistent local demo, use `npm run dev:demo`. It uses `PORT`, `DEMO_APP_ORIGIN` (or `APP_ORIGIN`), `DEMO_APP_BIND_HOST`, `DEMO_MONGODB_HOST`, `DEMO_MONGODB_PORT`, `DEMO_MONGODB_REPLICA_SET` and `DEMO_MONGODB_DB_NAME` from the environment. It keeps its data under `var/mongo-demo-replica` and uses local mail configuration. Stop any other app using the configured web port first. Local dashboard logins for this workspace are stored in the ignored `var/admin-credentials.txt` file. `npm run db:demo:serve` starts just the replica when you want to run the web process separately.

### First administrator

The configured Atlas database has a verified super administrator at `admin@goldentender.local`. The generated password is in the ignored local file `var/admin-credentials.txt`. Use the email and password form on `/login` to open `/super-admin`.

Set `BOOTSTRAP_NAME`, `BOOTSTRAP_EMAIL` and `BOOTSTRAP_PASSWORD` privately in the environment. Use a unique password of at least 16 characters. Run `npm run staff:bootstrap`, then remove the bootstrap values from the environment. The command provisions one verified super administrator. A super administrator can change roles for eligible accounts in the account register. Changing or suspending an account invalidates its active sessions. Recover locked staff accounts through an authorized database operator and record the action in the operational audit trail.

### Google sign-in

The redirect URI uses the configured request origin (`APP_ORIGIN` or a trusted value in `APP_ORIGIN_ALIASES`) followed by `/auth/google/callback`. Register the exact callback for each configured origin in the Google Cloud OAuth client. Rotate the client secret shared during setup before the deployment and restart the web process after changing it. Keep OAuth callback query strings out of proxy logs. [Google OpenID Connect setup](https://developers.google.com/identity/openid-connect/openid-connect)

Approved email/password users sign in and select **Connect Google account** in Settings. Golden Tender stores Google's account identifier for future sign-ins. Exchange and ID tokens are used during the request and discarded. Deployment needs the unique Google account index from `npm run db:indexes`.

The integration suite tests callback state, PKCE, token claims, account creation and linking through a simulated provider. Google accepted the real localhost authorization redirect. A live account has yet to complete Google's consent step.

## Staff workflows

| Role | Dashboard | Main tools |
| --- | --- | --- |
| Super administrator | `/super-admin` | Staff access, role assignments, audit activity and administrative tools |
| Administrator | `/admin` | Tender publication, enquiries, customer accounts and public content |
| Staff | `/staff` | Tenders, imports, directory entries, enquiries and client requests |
| Salesman | `/salesman` | Client requests, contact activity and approval outcomes |
| Customer | `/account` | Saved tenders, saved searches and account preferences |

Sign-in opens the matching dashboard. Admins can create and manage Staff, Salesmen and Customers. Super Admins can also create and manage Admins and other Super Admins. Use **Staff access** to change roles, replace pending activation links, suspend access, or reactivate accounts. Role and suspension changes invalidate existing sessions. The service protects the last active super administrator.

Super Admins can open **Staff access → Configure access** on an administrator or staff account and select its enabled features individually. Save access applies the selection to dashboard navigation and server routes, while Restore role defaults reinstates the account's default access. Permission changes take effect on the next request and open workspaces refresh automatically within three seconds while visible, keeping the existing sign-in session. Super Admin-only operations, including account deletion and configuring permissions, remain restricted.

Register each new management feature once in `permissionGroups` in `src/security.js` with its unique permission key, route, label, description, navigation section and intended default roles. Configure feature access, workspace menus and the dashboard tools use this registry automatically. Protect the new route with `permit()` using the same key. A feature with no default roles starts as an explicit Super Admin grant. Storage overview may be delegated while capacity changes and data cleanup require the Super Admin role; attendance settings and shift management have independent permission controls.

**Employee attendance** is available in the management navigation for Super Admins and accounts with Attendance management access. All internal account roles have **My attendance**. The register uses IST calendar dates, records completed password, Google and two-factor sign-ins, records explicit sign-outs, and tracks visible authenticated website tabs automatically with a heartbeat every ten seconds. Away presence defaults to five minutes and can be configured in minutes, hours or days (up to 365 days) from Attendance settings. Heartbeats stop when the employee hides the tab or switches applications, a departure observation starts the away countdown, and presence resumes immediately when they return. The account appears offline after the configured grace period. Attendance reports count brief departures within the configured grace period as continuous work. Longer gaps between activity periods count as inactive only after the grace period expires. Explicit sign-outs end sessions immediately, and overlapping sessions count only once in daily and monthly totals. The daily activity view shows sign-in, sign-out, active intervals and recorded workspace actions for the selected date, and its totals include all matching employees across pages. Reports update every five seconds without resetting filters or creating attendance activity. Attendance starts when the system first observes activity; Super Admins can configure the working week and individual holiday dates. The default schedule is Monday to Friday with an eight-hour daily target. The working-week configuration is company-wide and reports use the currently configured schedule. Permanent staff account deletion also deletes its attendance records.

Super Admins manage named schedules under **Shifts and lunch breaks**, with an optional company default and individual employee assignments. Each shift and assignment has an effective date. Changes to timings apply from that date and historical shift timings remain available. Scheduled lunch is marked On lunch whether a website session exists or not. Reports count elapsed scheduled lunch separately, exclude any overlap from working time and exclude the lunch window from inactive gaps. The away timeout pauses during lunch. Regular work is recorded within assigned scheduled hours; work outside them and on scheduled off days is classified as overtime. Total work equals regular work plus overtime. Employees without a configured shift retain the existing work-time calculation and company daily target. Overnight shifts follow the workday on which the shift starts, with hours allocated to their respective IST calendar dates. Archived shifts are unavailable for new assignments; existing and historical assignments remain valid until reassigned.

Super Admins can open **Storage** at `/admin/storage` to refresh live database and per-collection measurements. Dedicated or self-hosted installations use the disk capacity reported by MongoDB. When Atlas returns cluster usage without a disk capacity, enter the capacity from the Atlas plan in MiB on the Storage page. Remaining space then updates against the live cluster usage. The collection list shows MongoDB document sizes, index allocation and disk allocation. Cloudinary usage and the actual registered media sizes appear separately. Browse eligible records to permanently delete them with the current super administrator password. File deletion clears unreferenced Cloudinary assets and any legacy GridFS contents. Tender deletion clears its dependent records, and system collections retain their normal management workflows. Storage deletion actions are audited. MongoDB may retain unused disk allocation for later reuse after deletion.

On startup, legacy Support and Tender Operator accounts become Staff and retain their existing enquiry or tender permissions. Legacy Subscriber accounts become Customers. The migration preserves account IDs, passwords and pending activation links.

For a new staff invitation, copy the one-time activation link and give it privately to its intended recipient. It expires after 24 hours. The recipient chooses their own password. Existing verified accounts can receive eligible roles through **Accounts**. The activation link is visible once when issued, and replacing it invalidates the previous link.

Super Admins can require two-factor authentication for every role under **Website settings**. The website-wide switch defaults to disabled. Each account has an independent preference under **My account → Two-factor authentication**. A sign-in requires a TOTP authenticator whenever at least one of these settings is enabled. Existing enrolled accounts are migrated to an enabled personal preference to preserve protection. Turning off the website requirement leaves personal preferences intact. The same policy applies to password and Google sign-ins on localhost and in production.

### Salesmen and client onboarding

Admins and Super Admins create salesmen under **Salesmen** with a name, email, phone, state, city, and password. Employee IDs increment from `001`. Salesmen sign in at `/login` and open `/salesman`.

Staff use **Manage clients** to submit a client's first and last name, business name, email, phone, state, and city. Mark a client as called when the call has happened. The salesman dashboard and manager detail view show requests submitted today in India, distinct clients called, and approval outcomes. Admins and Super Admins can approve or reject requests from **Client requests**.

Approval creates the account and queues an email with the client's email address, initial password, and sign-in link. Initial passwords require at least eight characters, including uppercase, lowercase, and a number. The app encrypts the queued password and the worker clears it from the job after processing. Delivery uses the configured Brevo sender in production. Local mail can be inspected under `var/mail`. Run `npm run db:indexes` before deploying to install the employee-ID and pending-request constraints.

### Website settings

Administrators and super administrators can open **Website settings** in the management sidebar. The logo and website name update the public masthead, footer, browser metadata and staff workspace. Website logo settings provide an optional visible name, separate desktop/mobile logo dimensions and name size, logo placement around the name, header alignment and bounded desktop/mobile positioning offsets. Sliders and exact pixel inputs stay synchronized and update the desktop or mobile live preview before saving. The stored website name supplies page metadata and accessible link names. Upload a separate transparent text PNG (up to 2 MB) to display alongside the logo, switch between typed text and the saved image, and adjust its desktop/mobile width and height. The image is stored separately as lossless WebP with transparency preserved. Save a named version in the logo layout editor to preserve both uploaded images and the current layout values without publishing changes. Restore a version to apply it to the public website and workspace, or delete an unused version from the saved versions list. Upload a static PNG, JPEG or WebP up to 2 MB. Company name, address, contact number, WhatsApp, email, GSTIN, support hours, directions and social profiles update the footer and the contact and callback pages from the same record. The enquiry detail page reads that record too.

Enable **Maintenance mode** to show a custom message and temporarily return HTTP 503 to public visitors. Staff retain access to sign-in and the workspace and can preview the public site while signed in. Turn maintenance mode off in the same settings form to restore public access.

### Dashboard filters

Open **Detailed filters** on tenders, enquiries, accounts, staff access, categories, directory entries, import history and review, public content, and audit history. The controls vary with the records, including dates, status, role, assignee, category, visibility or sort order where relevant. Filters apply on the server, carry across result pages, and preserve the current Trash view. Use **Filter dashboard activity** on a dashboard to choose a time window for its activity panels. Summary counts show current totals.

- Tender operators can create draft notices, edit and publish them, unpublish or archive them, manage directory entries, and review duplicate candidates. A material edit to a published tender asks for a public amendment note. Public visibility and publication status are independent. Directory names should match the names staff enter on notices.
- **Depts** is available to Super Admins, Admins and Staff. Add procurement departments such as GeM or PWD, then select them when adding a tender. The **Categories** register is generated from tender data. Enter category and subcategory names directly on the tender form, select suggested names used previously, and rename or clear assignments in the register. Tender type is optional. Source name, official notice URL, provenance and eligibility are no longer required or displayed on the editor.
- Tender and enquiry registers show **Edit** and **Delete** beside each record. Department and directory entries have equivalent controls. Category assignments can be renamed or cleared without deleting tenders. The tender register also provides bulk deletion and separates current notices from old tenders.
- Each tender receives a read-only numeric monthly serial (for example `000001`) and a public reference such as `12-GT-000001`. The month follows Indian Standard Time and the serial restarts at `000001` for every calendar month. The calendar year is tracked internally; the same visible code can appear in different years and search returns all matching visible tenders. References are assigned atomically at creation, remain fixed on editing, archiving, deletion or restoration, and are never reused within a month. Existing tenders receive a reference based on their creation month, and staff and public search retain lookups by former public codes. Original source references remain private on Golden Tender and searchable by authorized staff. Tender Type is optional. Original references may still appear at the official issuing authority’s website or within documents supplied by that authority.
- Import CSV or XLSX from **Staff → Imports**. Download the updated template and column reference. Include `title` and `authority`, and use the exact names of configured departments. Category and subcategory can be entered manually. Files can contain up to 100 rows and 512 KB. Enter local IST date-time values, date-only values as `YYYY-MM-DD`, or timestamps with explicit UTC offsets. INR values accept up to two decimal places. Matching authority and reference identifies corrections, which require explicit approval. Import commits run transactionally.
- Add optional PDF, DOC, DOCX, JPG, PNG and WebP attachments from tender creation or editing. Super Admins set the maximum files per tender (0–20) and their chosen size per file in MB or GB in **Website settings → Tender uploads**. The defaults are 10 files and 2 MB each, with up to five files per form submission. New media streams through temporary files into authenticated Cloudinary storage. MongoDB keeps verified asset references and metadata. Legacy inline and GridFS files remain readable during migration. Hosting request limits and Cloudinary plan limits apply. Documents above the ClamAV scanner’s 2 GB capacity remain private when using ClamAV. On Windows, the server can use Microsoft Defender's single-file scan without remediation. Validated, re-encoded photos are released immediately. The web server and standalone worker scan queued documents from their stored media and release clean results. Choose **Scan and release** for an immediate scan when a scanner is detected. If the web host lacks a scanner, run the worker on any scanner-enabled host connected to the same database and Cloudinary environment. Upload, scan, release, withdrawal and removal actions are audited. Public downloads require released, clean files and published public tenders. Local demo tenders support released uploads for testing. Production excludes demo tenders. Official document URLs remain supported as one label and URL per line.
- Support staff can assign and resolve contact and callback requests. Administrators can review accounts and alert consent, suspend eligible accounts, review audits, and save drafts or publish approved content and policies.

## Email and account operations

Previously issued verification codes can still be used on `/verify-code`. A code expires after 15 minutes and accepts at most five incorrect attempts. Resends are limited to one per minute per address. Password recovery uses a time-limited link. Client account emails, recovery links, and verification codes take priority over optional tender alerts. Optional alerts still require opt-in and support unsubscribing.

The worker polls the durable queue and scans for matching recent open notices every five minutes. It rechecks the recipient, preferences and notice before sending. Each recipient and notice pair has one alert job. Provider retries reuse the idempotency key within the provider window. The database records accepted, skipped or failed jobs. When switching from the local outbox to Brevo, request a fresh code to create a job for the live transport. Acceptance by Brevo does not confirm arrival in Gmail.

For local testing, inspect `var/mail` and open the verification or reset link from the private message file. Clear old local messages after testing. Use `MAIL_TRANSPORT=brevo` only when you intend to send mail. Configure the sender domain, publish the verification, DKIM and DMARC records supplied by Brevo, and verify SPF alignment for your sending setup. [Brevo domain setup](https://help.brevo.com/hc/en-us/articles/35337929909778-Set-up-your-domain-in-Brevo) · [Brevo retry idempotency](https://developers.brevo.com/docs/heterogenous-versions-batch-emails)

Passwords use Argon2id with 64 MiB, three passes and one lane. Account links use random single-use tokens, server-side hashes and atomic consumption. The web app uses shared MongoDB sessions and CSRF protection. If there are several web replicas, apply deployment-wide limits for account, enquiry and upload requests at the edge in addition to per-process limits.

## Deployment and recovery

### Production hosting

Build with Node.js 24 using `npm ci --include=dev && npm run build` and start with `npm start` or `node app.js`. For hosting panels with an application startup file field, select the root `app.js`, which starts the Express server directly. The `src/server.js` entry also supports existing startup commands. Set `NODE_ENV=production`, `APP_ORIGIN` to the public HTTPS origin, and `PORT` to the configured listen port or use the hosting platform's supplied port. Configure the required MongoDB, session and mail environment variables as well.

Forgot-password emails use the origin saved by the web process when the request was received. To support multiple domains, list additional full website origins in `APP_ORIGIN_ALIASES`. Requests for unconfigured hosts fall back to `APP_ORIGIN`. Each new deployment should set its own actual public origin, and an external mail worker can deliver queued reset links using the saved origin.

Prefer `TRUST_PROXY_CIDRS` with comma-separated addresses or subnets for trusted ingress proxies. Leave proxy trust at `0` for a directly exposed server. Use `TRUST_PROXY_HOPS` only when every path to the app has a known hop count. Restrict direct ingress access and have the last trusted proxy remove or overwrite `X-Forwarded-For`, `X-Forwarded-Host`, and `X-Forwarded-Proto`. Verify that distinct clients have distinct `req.ip` values and that a forged header does not change the identity. [Express proxy documentation](https://expressjs.com/en/guide/behind-proxies/)

Supply `MONGODB_URI`, `MONGODB_DB_NAME`, `CLOUDINARY_URL`, `SESSION_SECRET`, `BREVO_API_KEY` and `BREVO_SENDER_EMAIL` in the runtime environment. Set both Google OAuth credentials if Google sign-in is enabled and register the deployed HTTPS callback as described above. The `.env` file is optional when the runtime injects these variables.

### Existing media migration

`npm run media:migrate` reports the existing MongoDB media inventory. `npm run media:migrate -- --copy` uploads and verifies each legacy file against its Cloudinary copy, then records the Cloudinary reference while retaining the original for compatibility with older deployments. After every web and worker process has been updated with the Cloudinary-enabled code and credentials, run `npm run media:migrate -- --purge-legacy` to verify and remove the obsolete MongoDB file bytes. Both migration modes can be rerun and retain originals if verification fails. Current logo and wordmark assets, saved branding versions and tender attachments are supported. Cloudinary media access stays behind Golden Tender's existing authorization and scanning rules.

Use `GET /healthz` as the HTTP readiness check. It returns `200` when MongoDB responds and `503` when the database is unavailable. Readiness remains available during website maintenance mode.

When indexing is enabled, `/robots.txt` points crawlers to `/sitemap.xml`, which serves the XML `<urlset>` directly (up to 50,000 URLs). `/sitemap.txt` lists up to 50,000 public URLs as plain text, and `/sitemaps/:part.xml` provides paginated sitemap chunks.

The crawler route, XML/text sitemaps, structured data, and GEO discovery code are in `src/seo.js`. Page titles, canonicals, indexing directives, and social previews use `src/views/partials/head.ejs`.

The browser displays the native XML tree. Each eligible URL includes its location, a last-modified timestamp when available, and estimated change frequency and relative priority by page type.

- Build CSS in CI or before starting the production process. Deploy the web process and worker with the same origin, environment secrets and database. Run `npm run db:indexes` with the migration principal before accepting traffic. Test new indexes on a restored copy first when changing an index definition. Keep the runtime account restricted and audit access limited.
- Terminate TLS at the hosting ingress or your own reverse proxy and configure HTTP-to-HTTPS redirection there. Use request IDs to match generic error screens with server events. Keep HTTP access logs free of staff activation, verification, reset and unsubscribe path tokens. Track worker failures and queue age. Confirm restart and cancellation behavior before deployment.
- Configure encrypted Atlas backups or a restricted backup job. Restore into an isolated replica set before switching traffic. Check record counts, unique indexes, publication permissions, imports and mail queue state. Keep the worker stopped against a restored copy until outstanding jobs have been reconciled.
- Configure deletion and retention periods with the client. Accept access, export and deletion requests through support, verify the requester's identity, and use a restricted admin operator to export their user-owned records or delete eligible account data, sessions, saved searches, saved tenders and queued mail. Keep any legally required audit and operational records under the approved retention policy. The application records alert opt-in and the current delivery preference.

## Indexing and launch decisions

`APP_ORIGIN` is the canonical host. The production site uses `/sitemap.xml` at that origin. Public tender listings and populated state, city and category landing pages can be indexed. Valid listing pagination has its own canonical URL. Search queries, filters, sorting, account pages and staff pages carry `noindex`. Older `/browse` URLs permanently redirect to tender search, with relevant filters preserved for previously registered listings. Drafts, archived, deleted and restricted notices return 404.

Sitemaps use published public data and cache each result in the web instance for `SITEMAP_CACHE_MS`, 60 seconds by default. An unpublished URL leaves every cached sitemap within one cache interval and its detail page returns 404 immediately. XML files contain up to 5,000 URLs per part. Tender `lastmod` uses the public publication timestamp when recorded. Query URLs remain crawlable so crawlers can read `noindex`. [Google indexing directives](https://developers.google.com/search/docs/crawling-indexing/block-indexing)


Set `GOOGLE_SITE_VERIFICATION_FILE` to the original `google…html` filename for the host you are verifying. Existing verification files placed unchanged in `public/` are also served at the root of the configured public host. Keep previously verified files deployed. The sitemap and canonical origin use `APP_ORIGIN`.

The public `/guides` page links to practical tender guides. Regional landing pages are limited to populated, frequently used locations and categories. `/llms.txt` and `/llms-full.txt` include links and a generation timestamp. These features do not guarantee search ranking or AI citations.

For optional IndexNow submission, set `INDEXNOW_KEY` to a unique key of 8–128 letters, digits or hyphens on the web and worker processes. The key is served at `/<key>.txt`. With indexing enabled and an HTTPS origin, public tender changes are queued for the worker. Search engines decide whether and when to crawl. Without a key, no submissions are made. Verify the production property in Google Search Console and Bing Webmaster Tools, submit the sitemap, and monitor indexing, search traffic and Core Web Vitals there. Configure HTTP-to-HTTPS redirects at the hosting ingress and verify them after deployment.

For private staging, leave `ALLOW_INDEXING=false` and set `STAGING_PASSWORD` to a separate secret over HTTPS. The Basic authentication username is `staging`. `/healthz` remains available for the host. After deploying production, verify the canonical HTTPS property in Search Console, open **Sitemaps**, and submit `/sitemap.xml`. Submission is pending. [Search Console sitemap submission](https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap#submit)

### Traffic policies

Configure limits with `RATE_<POLICY>_LIMIT` and `RATE_<POLICY>_WINDOW_MS`. All production web instances use the same MongoDB `trafficcounters` collection. Run `npm run db:indexes` to install its expiration index. Development uses in-process counters. Each counter has a fixed window starting with the first request after expiry, so allowance can be spent on both sides of a reset. Anonymous traffic uses the client IP and IPv6 `/56` grouping. Search also counts toward `PAGE`. Static assets, including versioned assets, crawler files and internal health checks bypass the page counter.

| Policy | Default | Key and behavior |
| --- | --- | --- |
| `PAGE` | 180 per minute | IP, dynamic public pages |
| `SEARCH` | 60 per minute | Signed-in account or IP, search and scoped listing filters |
| `LOGIN_IP` | 5 failures per 3 minutes | IP, successful responses are removed from the counter; five failed credentials also silently lock that IP for 5 minutes |
| `LOGIN_ACCOUNT` | 5 failures per 15 minutes | HMAC of the normalized address, adds a 750 ms delay to subsequent attempts and permits a valid sign-in |
| `MAIL_IP` / `MAIL_DESTINATION` | 5 / 5 per 3 minutes | IP and HMAC of the normalized destination, shared by resend and recovery, including unknown addresses |
| `OTP_IP` | 5 per 3 minutes | IP, shared by recovery/resend and email-code verification, with five incorrect attempts per active email code, 15-minute challenge expiry and single-use consumption |
| `CONTACT` | 5 per 10 minutes | IP across contact and callback forms |
| `IMPORT` | 12 per 15 minutes | Staff account across preview and commit. `IMPORT_CONCURRENCY` separately caps active jobs across instances at two by default |

Supporting policies run in 15-minute windows by default. `AUTH_LINK` allows 20, `STAFF_MFA` 12, `GOOGLE` 20, `GOOGLE_CALLBACK` 30, `STAFF_INVITE` 15, `STAFF_WRITE` 35, `UPLOAD` 15, `ACCOUNT_WRITE` 40 and `UNSUBSCRIBE` 20. OAuth callbacks have their own bucket. Import slots renew during work and are released before the preview or commit response. An interrupted import reservation expires after the last renewal within the configured `IMPORT_LEASE_SECONDS` (default 120 seconds, range 60–900).

On a counter-store error, page and search limits allow traffic through while sensitive and write policies stop the action. Monitor the structured `Traffic limit reached` and `Traffic policy unavailable` events by policy and request ID. Sign-in and mail responses omit quota headers. Before enabling production traffic, test multiple application instances through the actual ingress and review 429 rates for office networks. [Express Rate Limit stores](https://express-rate-limit.mintlify.app/reference/stores)

Super Admins can open **Security & traffic** at `/super-admin/security`. The application records failed sign-ins, five-minute temporary IP locks, unlock actions and application request telemetry for 30 days. The page shows active locks, high-volume IPs, HTTP 429 activity and security events, and supports Super Admin-only IP unblocking plus Excel and PDF exports. A locked visitor receives only the generic sign-in failure message and is not told that an IP lock exists.

Before launch, confirm approved tender sources, collection permissions, expected record and email volume, fields for public and premium use, retention and support procedures, and final legal wording. Confirm commercial terms separately, including prices, gateway, recurring billing, GST invoices and refunds. This build starts with staff entry and import. Checkout and automated source ingestion require those approvals and specifications.

## Mobile Web Push

The public website displays an opt-in banner above the header when Web Push is configured. Visitors can subscribe without an account, close the banner, or disable notifications later through **Notification settings** in the footer. iPhone and iPad users need to add the site to the Home Screen and open it from there on supported versions.

Super Admin can open **Push notifications** in the workspace sidebar to compose broadcasts, schedule them in IST, send a test to an already subscribed device, review queue history, and enable automatic public tender and 24-hour closing alerts. Automatic alerts are off until enabled. Notifications link to a path on the website. Optional images must be existing files under `/assets/`.

Generate a stable VAPID key pair once with `npm run push:keys`. Set `PUSH_VAPID_PUBLIC_KEY`, `PUSH_VAPID_PRIVATE_KEY`, and `PUSH_VAPID_SUBJECT` (an HTTPS contact URL or mailto address) in the environment of every web and worker process. Keep the private key secret and reuse the same pair across restarts and instances. Rotating keys requires visitors to subscribe again. The website must use HTTPS in production. Localhost is supported for development.

When developing on localhost, set `PUSH_PUBLIC_ORIGIN` to the public HTTPS origin to accept full production URLs in the notification composer. It defaults to `APP_ORIGIN`. Restart the process after changing it.

The web process runs the push queue while it is online. The separate worker also processes it. Push delivery uses browser-operated push services and requires no paid notification provider. Hosting, database and network usage still apply. Sent counts mean the push service accepted the message; they do not confirm the phone displayed it. Test on an actual Android or installed iOS device before launch.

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
