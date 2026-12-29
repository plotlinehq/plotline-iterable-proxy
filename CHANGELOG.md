# Changelog

Versions follow [semantic versioning](https://semver.org). A major version means you
have to change something when you update.

## v1.1.0

### Added

- Optional limits on sends: approved Iterable campaigns (`allowed_send_campaigns`) and
  volume (`max_sends_per_minute`, `max_sends_per_day`).
- Optional limits on profile writes: approved fields (`allowed_write_fields`) and
  volume (`max_profile_writes_per_minute`, `max_profile_writes_per_day`).
- `/health` reports these settings.

All of these are off by default.

### Fixed

- A send or profile write must name one user ID. A list or an object as the user ID is refused.
- A send, profile write or webhook whose body is not a JSON object gets `400`.

### When you update

`terraform apply` also turns on item expiry (TTL) for the existing DynamoDB table, used
only to remove old counters. The email to user ID entries do not expire.

## v1.0.0 (2026-12-23)

First tagged version.

### Added

- Optional front door check (`require_origin_secret`): refuses requests that did not
  come through your own front door, such as Cloudflare.
- Optional export limits (`max_export_hours`, `max_rows_per_request`,
  `max_rows_per_day`).
- Optional webhook secret check (`verify_webhook_secret`).
- `/health` reports which of these controls are on.

All of these are off by default.

### Changed

- Exports and list reads need `Accept-Encoding: gzip`, and get `406` without it. This
  lets the caller detect a download that was cut off.
- A slow download gets a blank line every 5 seconds, so a front door does not close it
  as idle. Callers must skip blank lines.

### If you deployed before v1.0.0

`terraform apply` also gives the Lambda role `dynamodb:GetItem` and
`dynamodb:UpdateItem` on the existing table. New secrets are created only for the
controls you turn on.
