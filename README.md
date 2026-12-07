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
- You can read all of the code: five files under `src/`, no third-party dependencies.

## What Plotline can and cannot do through the proxy

| Request | Behaviour |
|---|---|
| List campaigns, templates, lists, channels, message types | Passed through. Staff email addresses are removed. |
| Send email / SMS / push (`/api/{email,sms,push}/target`) | Allowed only when addressed by `recipientUserId`. A request addressed by email is refused. |
| Write a field on users (`/api/users/bulkUpdate`) | Allowed only when addressed by `userId`. |
| Members of a list (`/api/lists/getUsers`) | Returns user IDs only. When Iterable reports a member by email, the proxy converts it to the user ID inside your account (see "Email to user ID table"). A member with no user ID is left out. |
| One user's profile (`/api/users/byUserId/{id}`) | Returned after filtering (see below). |
| Export of users and events (`/api/export/data.json`) | Each row is filtered (see below). Only `user`, `customEvent`, `purchase`, `emailSubscribe`, `emailUnSubscribe` can be exported. |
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
  user ID. No readable email is stored. Only the Lambda can access the table.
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

## Settings you control (`terraform.tfvars`)

| Variable | Effect |
|---|---|
| `allowed_user_fields` | If set, ONLY these profile fields are returned (plus the kept fields above). PII fields stay blocked even if listed. |
| `allowed_events` | If set, ONLY these custom events are returned. |
| `allowed_event_properties` | If set, ONLY these event properties are returned. |
| `blocked_fields` | Extra field names to remove everywhere. |
| `read_only` | If `true`, sends and profile writes are refused; Plotline can only read. Useful for a first trial. |
| `iterable_region` | `US` or `EU`. |
| `plotline_webhook_url` | The Plotline callback URL Plotline gives you. Leave empty to disable webhook forwarding. |

## Deploy

Requires Terraform >= 1.5 and AWS credentials for your account.

```
cd terraform
terraform init
terraform apply
```

Then store your Iterable key (this keeps it out of Terraform state):

```
aws secretsmanager put-secret-value \
  --secret-id iterable-pii-proxy/iterable-api-key \
  --secret-string 'YOUR_ITERABLE_SERVER_SIDE_KEY'
```

Give Plotline two things:

```
terraform output -raw proxy_url
aws secretsmanager get-secret-value --secret-id iterable-pii-proxy/proxy-key --query SecretString --output text
```

In Iterable, point the system webhook at `terraform output -raw webhook_url`
and keep the authentication header Plotline gave you. The proxy forwards that
header to Plotline unchanged.

## Verify it yourself

```
node --test test/proxy.test.mjs
```

The tests feed the filter rows containing emails, names, phone numbers, device
tokens and bank details and assert none of them appear in the output.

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
terraform destroy
```
