# SMS reminders

The API sends two reminders through the SOAP `sendMessageOneToMany` operation used by the Sababar ERP:

- Follow up once, at least 72 hours after a driver's case was created, while the case is still active in `NEED_DECLARED`.
- Remind once, five Tehran calendar days before an unpaid installment's due date.

The worker checks every 15 minutes. A unique database key prevents multiple API instances from sending the same reminder. Delivery rows contain status and provider error codes only; message text, phone numbers, and provider credentials are not stored in the reminder log.

Configure these API environment variables in Liara:

- `SMS_REMINDERS_ENABLED=true`
- `ARMAGHAN_SMS_ENDPOINT=<HTTPS SOAP endpoint supplied by Armaghan Rah>
- `ARMAGHAN_SMS_ORIGINATOR=50004725010`
- `ARMAGHAN_SMS_USERNAME=<Liara secret>`
- `ARMAGHAN_SMS_PASSWORD=<Liara secret>`

The service rejects non-HTTPS endpoints and redirects. Store the username and password as Liara secrets; do not put them in `.env`, source files, or Git. The HTTP endpoint in the legacy ERP is not suitable for sending credentials from this API. Apply the Prisma migration before enabling the worker. SMS reminders stay disabled unless `SMS_REMINDERS_ENABLED` is exactly `true`.

Failed provider attempts are recorded and not retried automatically because a timeout can leave delivery status ambiguous and an automatic retry could send a duplicate SMS.
