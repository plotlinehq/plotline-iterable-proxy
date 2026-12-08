# Iterable PII proxy

A small AWS Lambda that you deploy in **your own AWS account**. It sits between
Plotline and Iterable:

```
Plotline  --(proxy key)-->  this Lambda  --(your Iterable key)-->  Iterable
Iterable  --(webhook)---->  this Lambda  --(email removed)------>  Plotline
```

- Your Iterable API key is stored in your AWS Secrets Manager. Plotline never sees it.
- Plotline gets a separate proxy key that only works against this Lambda.
- Every response is filtered inside the Lambda before it leaves your account.
- You can read all of the code: six files under `src/`. Nothing is installed from npm; the only
  library used is the AWS SDK that the Lambda runtime already includes.
- The Lambda has a public URL. Every request to it must carry the proxy key in the `Api-Key` header.

## What Plotline can and cannot do through the proxy

| Request | Behaviour |
|---|---|
| List campaigns, templates, lists, channels, message types | Passed through. Staff email addresses are removed. |
| Send email / SMS / push (`/api/{email,sms,push}/target`) | Allowed only when addressed by `recipientUserId`. A request addressed by email is refused. |
| Write a field on users (`/api/users/bulkUpdate`) | Allowed only when addressed by `userId`. |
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
| `plotline_webhook_url` | The Plotline callback URL Plotline gives you. Leave empty to disable webhook forwarding. |
| `aws_region` | AWS region to deploy to. Default `us-east-1`. This setting decides the region, not your AWS CLI default. |
| `name` | Prefix for every resource name. Default `iterable-pii-proxy`. |
| `secret_recovery_window_days` | How long AWS keeps a deleted secret. Default `0`: removed at once. See "Remove". |
| `memory_mb`, `log_retention_days`, `tags` | Lambda memory (default 512), log retention (default 14 days), tags for all resources. |

## Deploy

### Before you start

- Terraform >= 1.5, AWS CLI v2, and Node.js 22 (only for the tests and the check script).
- AWS credentials that can create a Lambda function, an IAM role, a DynamoDB table,
  Secrets Manager secrets and a CloudWatch log group.
- A server-side Iterable API key for your project.
- Everything is created in `us-east-1` unless you set `aws_region`. The `aws` commands
  below must use the same region, so set it once:

```
export AWS_REGION=us-east-1
```

### 1. Create the resources

```
cd terraform
terraform init
terraform apply
```

Terraform lists 12 resources and asks you to type `yes`. It takes about a minute
and creates the Lambda with its public URL and permissions, the DynamoDB table,
two secrets, an IAM role with its policy, and a log group. Nothing has to be
created by hand.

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
   add the header Plotline gave you (`Authorization` or `x-plotline-webhook-secret`).
   The proxy forwards only those two headers to Plotline, unchanged. The webhook
   route does not use the proxy key, and the proxy does not check the secret
   header itself: Plotline checks it and rejects a webhook without it.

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

If a request fails with `502`, the cause is in the Lambda's CloudWatch log group
(`/aws/lambda/iterable-pii-proxy`).

## Verify it yourself

From the repository root:

```
node --test test/proxy.test.mjs
```

The tests feed the filter rows containing emails, names, phone numbers, device
tokens and bank details and assert none of them appear in the output. They cover
the request rules, the health report and the filter (`proxy.mjs`, `health.mjs`,
`sanitize.mjs`); the check script
in "Deploy" step 3 covers the deployed Lambda.

CloudWatch logs record row counts per request and the path of any refused
request, never row contents.

## Limits

- One request can run for at most 15 minutes (AWS Lambda limit).
- Responses are streamed, so they are not limited to Lambda's 6 MB buffered
  response size. AWS still cuts a streamed response at 200 MB, so the proxy
  compresses streamed responses (gzip) for callers that accept it; that limit
  then applies to the compressed size. An export too large for one request
  (200 MB compressed, or 15 minutes) arrives incomplete, and Plotline has to
  ask for a shorter time window.
- A user whose Iterable `userId` is itself an email address is left out of
  every response, because the ID cannot be passed on without leaking the address.
- Email templates reach Plotline without their sender address, so the sender
  has to be set again in Plotline for a template imported from Iterable.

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
