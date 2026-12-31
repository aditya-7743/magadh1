# Magadh Library

Library management app with Neon PostgreSQL storage, Firebase Google sign-in and an IndexedDB offline outbox.

## Run locally

Run `python serve_local.py` from this workspace, then open http://localhost:8000/ for Google sign-in.
The frontend uses the authenticated hosted SQL API, so localhost and the online website share the same library data.

## Publish

Publish only `index.html`, `styles.css`, `modern.css`, `sw.js`, `manifest.json`, `icon.svg`, `release.json`, `README.md`, and the application JavaScript files in `js/`.
Never publish `server/`, `migration/`, `.private-migration/`, `.env` files, credentials, reports, or personal backups.

GitHub Pages generates the timestamp in `release.json` during deployment. Set `library-release-time` in `index.html` when preparing a release so the Settings footer also has a timestamp for localhost or an offline first visit.

## Storage and backup

- Library records are stored in PostgreSQL; Firebase is used for Google authentication.
- Photos load on demand. Edits are saved in an offline outbox and sent as atomic SQL operations.
- Conflicting edits are retained for review; failed requests do not silently discard local changes.
- Settings can export a JSON backup of the data saved on the server, including photos and archived payment history. If some edits are still waiting to sync, the `saved_data_only` file excludes those edits. The pending edits stay on the device for retry.
- Full replacement restores require a protected server import. The browser does not overwrite the live SQL database from an arbitrary backup.
- The original migration source and isolated staging schema remain separate from live records.

## Operational limits

The current compatibility layer downloads record metadata in bounded pages on first login; subsequent logins use incremental changes. It still caches the library metadata locally. Large-library server-only pagination is a separate optimisation; 20,000-student performance has not been established.

The SQL release was published without new tests or browser verification at the owner's request.

## Frontend release 71

Adds responsive Counter/Purse screens, Activity filter switches, configurable history limits (Activity 5 days; Attendance 90 days by default), top-of-page navigation, and safe pending-payment review.

This repository contains the public frontend only. The matching private backend and additive cashbook schema must be deployed separately before Counter/Purse, SQL history cleanup, and detailed payment validation responses become available. GitHub Pages publishing does not perform that backend upgrade.
