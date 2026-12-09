# Secrets

Some API calls need a secret the agent should never see, such as a CRM API key for a data action or a password for a web services integration. `request_secret` hands it over without the value passing through the chat.

## The flow

1. The agent calls `request_secret` with a `name` (lowercase letters, digits, `_` and `-`, up to 40 characters), an optional `description` (up to 300 characters) and an optional `org`.
2. The agent gets a link and passes it to you:

   ```
   Ask the person to open this link and enter the secret "crm_api_key" there (valid for 10 minutes):
   https://<name>.vercel.app/secrets/enter?t=...

   The page seals the value and shows the person a reference starting with gcsecret. that they paste back into the chat.
   Use it in a request body or query as { "$secret": "<the pasted reference>" }. You never see the value, and you do not need to.
   ```

3. You open the link. The page shows the secret's name, the org, the email it was requested for and the reason the agent gave. Continue only if you are that person and asked for it.
4. You type the value (at least 8 characters, at most 8,192 bytes) and click **Seal secret**.
5. The page shows a sealed reference, `gcsecret.…`, and when it expires. Copy it into the chat.
6. The agent uses the reference in a request body or query:

   ```js
   await genesys.request({
     method: "PUT",
     path: `/api/v2/integrations/credentials/${encodeURIComponent(credentialId)}`,
     body: { name: "CRM", type: { name: "userDefined" }, credentialFields: { apiKey: { $secret: ref } } },
   });
   ```

The server swaps the value in outside the sandbox, right before the request goes to Genesys. A marker is exactly `{ "$secret": "<ref>" }`; one request may use up to 50 references. Storing a secret in Genesys is a write, so a call like the one above runs in `execute_write`.

## What the agent can see

Nothing of the value. From the first use of a secret in a run, every response, log line, error and the result are redacted: each string inside them has the value replaced with `[secret]`. Code cannot read a secret back in the same run.

`inspect_secret_ref` checks a pasted reference without opening it:

```
The reference holds the secret "crm_api_key" and can be used by this person in this org until 2026-12-10T16:04:00.000Z.
```

A reference that is invalid or expired, or that belongs to another person or org, gets a message telling the agent to call `request_secret` again.

## Limits

- The link works for 10 minutes and only in the browser that opened it (a cookie binds the form to the page).
- A reference works for `SECRET_TTL_SECONDS` (default 86,400, so 24 hours; 60 to 2,592,000), only for the same person in the same org. A reference made in a partner org does not work in your home org.
- The reference is encrypted with the server's sealing key. Rotating `SEAL_KEY` without `SEAL_KEY_PREVIOUS` makes every reference invalid.

Read the residual risks 3 to 6 in [SECURITY.md](../SECURITY.md) before you pass a secret: a secret written into a readable field can be read in a later run, and a data action or integration can send it onward.
