# Plotline Iterable Proxy

Use Plotline with Iterable without giving Plotline your Iterable API key or your
users' personal data.

This is a small AWS Lambda that you deploy in **your own AWS account** with one
Terraform command. It sits between Plotline and Iterable and removes personal
data (PII) from everything Plotline receives:

```
Plotline  --(proxy key)-->  this Lambda  --(your Iterable key)-->  Iterable
Iterable  --(webhook)---->  this Lambda  --(email removed)------>  Plotline
```

- Your Iterable API key is stored in your AWS Secrets Manager. Plotline never sees it.
- Plotline gets a separate proxy key that only works against this Lambda.
- Every response is filtered inside the Lambda before it leaves your account.
- You can read all of the code: six files under `src/`. Nothing is installed from npm; the only
  library used is the AWS SDK that the Lambda runtime already includes.
- The Lambda has a public URL, protected by the proxy key.

### Headers

| Call | Header | Who sets it |
|---|---|---|
| Plotline (or you) calling any proxy route, including `/health` | `Api-Key: <proxy key>`. Without it the proxy answers `401`. | Plotline. You only need it for the check script or your own tests. |
| Iterable calling the proxy's `/webhook` | `x-plotline-webhook-secret: <secret>`, or Basic auth with the secret as the password. No proxy key. | You, once, in Iterable's webhook settings. Plotline gives you the secret. |

The proxy passes the webhook header on to Plotline unchanged, and Plotline rejects
a webhook without it.

## Contents

- [Quick start](#quick-start)
- [What Plotline can and cannot do through the proxy](#what-plotline-can-and-cannot-do-through-the-proxy)
- [What the filter removes](#what-the-filter-removes)
- [Email to user ID table](#email-to-user-id-table)
- [Settings you control](#settings-you-control-terraformterraformtfvars)
- [Deploy](#deploy)
- [Security notes](#security-notes)
- [Verify it yourself](#verify-it-yourself)
- [Limits](#limits)
- [Update](#update)
- [Remove](#remove)

## Quick start

```
git clone --branch v1.1.0 https://github.com/plotlinehq/plotline-iterable-proxy.git
cd plotline-iterable-proxy/terraform
export AWS_REGION=us-east-1
terraform init
terraform apply
```

Then store your Iterable key, run the check script, send Plotline the proxy URL
and proxy key, and route Iterable's webhooks through the proxy. Each step is
described under [Deploy](#deploy).

## What Plotline can and cannot do through the proxy

| Request | Behaviour |
|---|---|
| List campaigns, templates, lists, channels, message types | Passed through. Staff email addresses are removed. |
| Send email / SMS / push (`/api/{email,sms,push}/target`) | Allowed only when addressed by `recipientUserId`. A request addressed by email is refused. You can limit which campaigns and how many, see "Limit sends and profile writes". |
| Write a field on users (`/api/users/bulkUpdate`) | Allowed only when addressed by `userId`. You can limit which fields and how many users. |
| Members of a list (`/api/lists/getUsers`) | Returns user IDs only. When Iterable reports a member by email, the proxy converts it to the user ID inside your account (see "Email to user ID table"). A member with no user ID is left out. |
| One user's profile (`/api/users/byUserId/{id}`) | Returned after filtering (see below). |
| Export of users and events (`/api/export/data.json`) | Each row is filtered (see below). Only `user`, `customEvent`, `purchase`, `emailSubscribe`, `emailUnSubscribe` can be exported. |
| Health report (`GET /health`) | Says which parts of the proxy work and how it is set up. Contains no Iterable data. |
| Look up a user by email, export jobs, deletes, anything else | Refused with `403`. |

## What the filter removes

Always removed, whatever you configure:

- `email`, and any field whose name indicates an email address, phone number,
  name, date of birth, postal address, IP address, location, device or push
  token, password, national ID, or bank detail (`src/sanitize.mjs` has the full list).
- Any text value that contains an email address or is shaped like a phone number, whatever the field is called.
- Iterable's internal bookkeeping (`itblInternal`).
- The sender address (`fromEmail`) of an email template.

Not filtered: the content you wrote into a template (subject, HTML, text) is
passed through as written, so an address typed into a template body stays in it.

Replaced with a non-identifying stand-in, so Plotline can still tell whether a
user is reachable on a channel:

- `phoneNumber` becomes the fixed text `REDACTED` when the user has a number, and is absent otherwise.
- `devices` keeps only `platform`, `endpointEnabled`, `applicationName`, `notificationsEnabled`. Tokens and device IDs are dropped.

Kept:

- `userId` (Plotline addresses users by it), timestamps, and the numeric
  subscription lists (`emailListIds`, `subscribedMessageTypeIds`,
  `unsubscribedMessageTypeIds`, `unsubscribedChannelIds`).
- Every other field, unless you restrict it with the settings below.

## Email to user ID table

Some Iterable projects report list members by email address. Plotline works
with user IDs, and emails may not leave your account, so the proxy converts
them itself:

- A DynamoDB table in your account maps a SHA-256 hash of each email to its
  user ID. No readable email is stored. This project grants access to the table only to the
  Lambda's role; administrators of your AWS account can read it like any other table.
- The table fills as user exports pass through the proxy (each export row
  carries both the email and the user ID).
- For an email that is not in the table yet, the proxy asks Iterable for that
  user, stores the answer, and returns the user ID.

To fill the table up front (optional, makes the first list syncs fast), request
the user export through the proxy for past date windows and discard the output:

```
curl -s -o /dev/null -G "$PROXY_URL/api/export/data.json" \
  -H "Api-Key: $PROXY_KEY" \
  --data-urlencode "dataTypeName=user" \
  --data-urlencode "startDateTime=2026-01-01 00:00:00" \
  --data-urlencode "endDateTime=2026-02-01 00:00:00"
```

## Settings you control (`terraform/terraform.tfvars`)

All settings are optional. To change one, create the file `terraform/terraform.tfvars`, for example:

```
read_only           = true
iterable_region     = "EU"
allowed_user_fields = ["plan", "signupDate"]
```

| Variable | Effect |
|---|---|
| `allowed_user_fields` | If set, ONLY these profile fields are returned (plus the kept fields above). PII fields stay blocked even if listed. |
| `allowed_events` | If set, ONLY these custom events are returned. |
| `allowed_event_properties` | If set, ONLY these event properties are returned. |
| `blocked_fields` | Extra field names to remove everywhere. |
| `read_only` | If `true`, sends and profile writes are refused; Plotline can only read. Useful for a first trial. |
| `iterable_region` | `US` or `EU`. |
| `require_origin_secret` | If `true`, requests that skip your front door are refused. See "Put the proxy behind Cloudflare". |
| `verify_webhook_secret` | If `true`, `/webhook` refuses requests without the Plotline webhook secret. See step 5. |
| `max_export_hours` | Longest time range one export can cover. `0` (default): no limit. Plotline's regular sync asks for up to 6 hours. |
| `max_rows_per_request` | Most rows one export or list request can return. `0` (default): no limit. |
| `max_rows_per_day` | Most export and list rows returned per UTC day. `0` (default): no limit. |
| `allowed_send_campaigns` | If set, ONLY these Iterable campaign IDs can be sent. |
| `max_sends_per_minute`, `max_sends_per_day` | Most messages per clock minute and per UTC day, over email, SMS and push together. `0` (default): no limit. |
| `allowed_write_fields` | If set, ONLY these user profile fields can be written. |
| `max_profile_writes_per_minute`, `max_profile_writes_per_day` | Most user profiles written per clock minute and per UTC day. `0` (default): no limit. |
| `plotline_webhook_url` | The Plotline callback URL Plotline gives you. Leave empty to disable webhook forwarding. |
| `aws_region` | AWS region to deploy to. Leave it out to use `AWS_REGION` from your shell (see "Before you start"). |
| `name` | Prefix for every resource name. Default `plotline-iterable-proxy`. |
| `secret_recovery_window_days` | How long AWS keeps a deleted secret. Default `0`: removed at once. See "Remove". |
| `memory_mb`, `log_retention_days`, `tags` | Lambda memory (default 512), log retention (default 14 days), tags for all resources. |

## Deploy

### Before you start

- Terraform >= 1.5, AWS CLI v2, and Node.js 22 (only for the tests and the check script).
- AWS credentials that can create a Lambda function, an IAM role, a DynamoDB table,
  Secrets Manager secrets and a CloudWatch log group.
- A server-side Iterable API key for your project.
- Choose the AWS region and set it once in your shell. Terraform and the `aws`
  commands below both use it, so they always agree:

```
export AWS_REGION=us-east-1   # or eu-west-1, ap-south-1, ...
```

  Use the same shell for every step. In a new shell, set it again first.

### 1. Create the resources

```
git clone --branch v1.1.0 https://github.com/plotlinehq/plotline-iterable-proxy.git
cd plotline-iterable-proxy/terraform
terraform init
terraform apply
```

The commands in the following steps are run from this `terraform` folder.

Terraform lists 12 resources and asks you to type `yes`. Before you do, check the
`aws_region` line under "Changes to Outputs": it is the region everything will be
created in. It takes about a minute
and creates the Lambda with its public URL and permissions, the DynamoDB table,
two secrets, an IAM role with its policy, and a log group. Nothing has to be
created by hand. The DynamoDB table is billed per request and the Lambda per
use; nothing runs while the proxy is idle.

Terraform state is a local file, `terraform/terraform.tfstate`. It contains the
proxy key in readable form, so keep it private or use an encrypted remote backend.

### 2. Store your Iterable key

Until this step is done, the proxy answers `503` (`PiiProxyNotConfigured`). The key is
picked up on the next request after you store it.

```
aws secretsmanager put-secret-value \
  --secret-id "$(terraform output -raw iterable_key_secret_name)" \
  --secret-string 'YOUR_ITERABLE_SERVER_SIDE_KEY'
```

Storing it this way keeps it out of Terraform state.

### 3. Check the deployment

```
export PROXY_URL="$(terraform output -raw proxy_url)"
export PROXY_KEY="$(aws secretsmanager get-secret-value --secret-id "$(terraform output -raw proxy_key_secret_name)" --query SecretString --output text)"
node ../scripts/check.mjs
```

The script sends four read-only requests and prints `PASS` or `FAIL` for each line:

```
PASS  A request without the proxy key is refused (HTTP 401, expected 401)
PASS  Looking a user up by email is blocked (HTTP 403, expected 403)
PASS  Health: iterableKey (stored)
PASS  Health: iterableApi (Iterable accepted the key)
PASS  Health: identityTable (the email to user ID table answered)
INFO  read-only: false, webhook forwarding: false, Iterable region: US
PASS  Lists are read from Iterable through the proxy (HTTP 200, no email address)
All checks passed. The proxy is ready to hand to Plotline.
```

| Line that fails | Meaning |
|---|---|
| `Health: iterableKey` | Step 2 is not done. |
| `Health: iterableApi` | Iterable rejected the key you stored, or could not be reached. |
| `Health: identityTable` | The Lambda cannot read the DynamoDB table. |
| `Health report (HTTP 401 ...)` | `PROXY_KEY` is wrong. |

The health lines come from `GET /health` on the proxy, which needs the proxy key
like every other route. It returns `200` when every part works and `503` when one
does not. It does not send a message and does not test webhook delivery.

### 4. Give Plotline two things

The proxy URL and the proxy key, from the two variables set in step 3:

```
echo "$PROXY_URL"
echo "$PROXY_KEY"
```

Send the key over a channel you trust; it is the only thing protecting the URL.

### 5. Webhooks

Iterable's system webhooks report what happened to a message (delivered, opened,
clicked, unsubscribed) and contain the user's email. They must reach Plotline
through the proxy, never directly: a webhook pointed straight at Plotline would
send the email outside your account. The deployment works for reads and sends
before this step is done, but Plotline receives no such reports until it is.
In this order:

1. Ask Plotline for your callback URL and the webhook secret header.
2. Put the callback URL in `terraform/terraform.tfvars` as `plotline_webhook_url = "..."` and run `terraform apply` again.
   Without this, `/webhook` answers `404`.
3. In Iterable, point the system webhook at `terraform output -raw webhook_url` and
   add the secret Plotline gave you, either as the header `x-plotline-webhook-secret`
   or as Basic auth with the secret as the password (see "Headers").
   The proxy forwards only those two headers to Plotline, unchanged. The webhook
   route does not use the proxy key. Plotline always checks the secret and rejects
   a webhook without it.
4. Optional: have the proxy check the secret too. Set `verify_webhook_secret = true`,
   apply, then store the secret. Until it is stored, `/webhook` answers `503`.

   ```
   aws secretsmanager put-secret-value \
     --secret-id plotline-iterable-proxy/webhook-secret \
     --secret-string 'THE_WEBHOOK_SECRET'
   ```

### Put the proxy behind Cloudflare

The Lambda URL stays public even with Cloudflare in front, so give the proxy a way
to refuse requests that skip it:

1. Set `require_origin_secret = true` and apply.
2. Store a long random value in the secret `plotline-iterable-proxy/origin-secret`
   (same command as above). Until it is stored, every request gets `503`.
3. In Cloudflare, add a request header rule that **sets** `x-proxy-origin-secret` to that value.

Every route, `/webhook` and `/health` included, then answers `403` without the header.
If you changed `name`, use it in place of `plotline-iterable-proxy` in the secret names.
A stored value that you later change is picked up when the Lambda next restarts.

### Limit sends and profile writes

These apply once `read_only` is off. For example, in `terraform/terraform.tfvars`:

```
allowed_send_campaigns     = [1234567, 1234568]
max_sends_per_minute       = 500
max_sends_per_day          = 50000
allowed_write_fields       = ["plotline_bucket"]
max_profile_writes_per_day = 100000
```

- **What a campaign ID covers.** Plotline sends through one Iterable campaign per
  channel and puts the message content in each request. The list controls which
  Iterable campaigns can be used. It does not check the content of a message.
- **Use the volume limits as a safety ceiling, well above your normal volume.** A send
  over the limit gets `429` and is not queued by the proxy. Plotline tries a refused
  email or push once more and does not retry an SMS, so messages over the limit can be lost.
- Every accepted request counts, even if Iterable then rejects it.
- While a send limit is on, scheduled sends (`sendAt`) are refused, because they would
  be delivered in another minute or day than the one they counted in. Plotline does not use them.
- Plotline writes up to 1000 users per request, and a request passes whole or not at
  all. A profile write limit below 1000 can refuse all of them.
- If the counter cannot be read, the request is refused.

### Changing a key later

To replace the Iterable key, repeat step 2. To replace the proxy key:

```
aws secretsmanager put-secret-value \
  --secret-id "$(terraform output -raw proxy_key_secret_name)" \
  --secret-string "$(openssl rand -hex 24)"
```

Terraform does not undo this. Send Plotline the new proxy key (step 4).

The Lambda reads both secrets once and keeps them while it stays warm. After you
change a key that was already stored, force a reload:

```
aws lambda update-function-configuration \
  --function-name "$(terraform output -raw function_name)" \
  --description "keys changed $(date +%s)" > /dev/null
aws lambda wait function-updated --function-name "$(terraform output -raw function_name)"
```

The old key can still be accepted for a few seconds after this. Run the check
from step 3 again to confirm.

### If something fails

Run the check from step 3 first; it names the part that is broken. If a request
fails with `502`, the cause is in the Lambda's CloudWatch log group, named
`/aws/lambda/` followed by the function name (`terraform output -raw function_name`).
For anything else, contact your Plotline account team.

## Security notes

- **Your Iterable key** exists only in your Secrets Manager and in the Lambda's memory.
  It is never returned by any route and never written to logs.
- **The Lambda URL is public.** The proxy key is what protects it, so treat that
  key like a password and replace it if it may have leaked (see "Changing a key later").
- **The webhook route takes no proxy key**, because Iterable cannot send one. The
  proxy strips personal data and forwards; Plotline accepts the forwarded webhook
  only with the secret header it gave you.
- **Terraform state** holds the proxy key in readable form. Keep the state file private.
- **Logs** record row counts per request, the path of any refused request, the event
  name and status of each forwarded webhook, and the message of any error. Rows are not logged, and the logs stay in your account.
- **The email to user ID table** stores SHA-256 hashes of emails, not emails.

## Verify it yourself

From the repository root:

```
node --test
```

The tests feed the filter rows containing emails, names, phone numbers, device
tokens and bank details and assert none of them appear in the output. They cover
the request rules, the health report and the filter (`proxy.mjs`, `health.mjs`,
`sanitize.mjs`). The check script in "Deploy" step 3 covers the deployed Lambda.

All of the code that runs in your account is in `src/`:

| File | What it does |
|---|---|
| `index.mjs` | Lambda entry point: reads the two secrets and the settings. |
| `lambda.mjs` | Turns a Lambda URL request into a proxy request and streams the answer back. |
| `proxy.mjs` | The rules: which requests are allowed, refused, or rewritten. |
| `sanitize.mjs` | The filter that removes personal data. |
| `writeControls.mjs` | The limits on sends and profile writes. |
| `identity.mjs` | The email to user ID table. |
| `health.mjs` | The health report. |

## Limits

- One request can run for at most 15 minutes (AWS Lambda limit).
- Responses are streamed, so they are not limited to Lambda's 6 MB buffered
  response size. AWS still cuts a streamed response at 200 MB, so the proxy
  compresses exports and list reads (gzip); that limit
  then applies to the compressed size. An export too large for one request
  (200 MB compressed, or 15 minutes) arrives incomplete, and Plotline has to
  ask for a shorter time window.
- Exports and list reads need the header `Accept-Encoding: gzip`, and get `406`
  without it. AWS ends a broken stream like a finished one, so the missing end of
  the gzip data is what tells the caller that rows are missing. The caller must
  treat incomplete gzip data as an error. Plotline's sync does. Cloudflare unpacks
  gzip for a caller that did not ask for it, which hides the missing end, so every
  caller must send this header itself.
- A slow download gets a blank line every 5 seconds, so a front door does not close
  it as idle. Callers must skip blank lines. Plotline's sync does.
- A user whose Iterable `userId` is itself an email address is left out of
  every response, because the ID cannot be passed on without leaking the address.
- Email templates reach Plotline without their sender address, so the sender
  has to be set again in Plotline for a template imported from Iterable.

- **Going over a row limit breaks the download** instead of ending it early, so an
  incomplete export is never mistaken for a full one. Once the daily limit is
  reached, exports and list reads get `429` until the next UTC day. Rows of a broken
  download still count, so set the limits well above your normal volume. Single-user
  reads and project metadata are not counted.

## Update

Each version is a git tag, and [CHANGELOG.md](CHANGELOG.md) lists what changed in it.
Nothing changes in your account until you check out a new version and apply it.
Your keys, URL and settings stay the same.

From the repository folder, with the version you want in place of `v1.1.0`:

```
git fetch --tags
git checkout v1.1.0
cd terraform
terraform init
terraform plan
terraform apply
```

Read the plan before you type `yes`. Run this in the same folder you deployed from,
because Terraform keeps its state there.

## Remove

```
cd terraform
terraform destroy
```

The two secrets are deleted at once, so you can deploy again straight away.
A new deployment has a new proxy URL and a new proxy key and an empty Iterable
key: repeat steps 2 to 4 and send Plotline the new values.
If you set `secret_recovery_window_days` above 0, AWS keeps the deleted secrets
for that many days and `terraform apply` fails during that time because the
names are still taken.
