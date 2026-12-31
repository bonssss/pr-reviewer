# Deploy Preglance for free

- **Vercel** serves the landing page and dashboard, and passes `/api` to Render.
- **Render** runs the API and PostgreSQL.
- **GitHub** sends pull request events straight to Render.

## Know the limits first

| Limit | What it means |
| --- | --- |
| The API sleeps after 15 minutes without traffic | The next visit or pull request waits about a minute. Preglance asks GitHub to resend the event that woke it, so the review arrives late instead of never. |
| **The free database is deleted** 30 days after creation, plus a 14-day grace period | Upgrade the database in Render before then to keep your reviews, rules and settings. Put the date in your calendar today. |
| No database backups on the free plan | See "Back up" below. |
| Vercel's free plan is for personal, non-commercial use | You need a paid plan once you charge for Preglance. |

## 1. Vercel: create the project

1. In Vercel, choose **Add New > Project** and import the repository.
2. Leave every setting alone, including **Root Directory** (the repository root).
   `vercel.json` has the rest. Deploy.
3. Copy the production address, for example `https://preglance.vercel.app`.
   The page opens, but signing in fails until step 3.

## 2. Render: create the API and database

1. In Render, choose **New > Blueprint** and pick the repository. It reads
   `render.yaml`.
2. Fill in the values it asks for:

   | Name | Value |
   | --- | --- |
   | `FRONTEND_URL` | The Vercel address, without a `/` at the end |
   | `BACKEND_URL` | **The same Vercel address** (sign-in returns through it) |
   | `GITHUB_APP_ID`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_WEBHOOK_SECRET` | The same values as in `backend/.env` |
   | `GITHUB_PRIVATE_KEY` | The whole content of the `.pem` file |
   | `OPENAI_API_KEY` | Your Gemini key |

   Render generates `JWT_SECRET` and `TOKEN_ENCRYPTION_KEY` itself.
3. Apply, and wait until `preglance-api` is **Live**.
4. Open `https://<your service>.onrender.com/health`. It should say `healthy`.

If the address is not `https://preglance-api.onrender.com` (Render adds letters
when a name is taken), change it in `vercel.json` and push to `master`.

## 3. GitHub App: point it at the new addresses

In the App's settings on GitHub:

1. **Callback URL**: add `https://<vercel address>/api/auth/github/callback`.
   Keep the `localhost` one if you still develop locally.
2. **Webhook URL**: `https://<your service>.onrender.com/api/webhooks/github`.
   Use the Render address, not the Vercel one.
3. **Permissions & events**: set **Issues** to read and write and subscribe to
   **Issue comment**, so that the `/review` command works. If the App is already
   installed, accept the new permission in the email or the installation settings.
4. Stop the smee.io relay. Your local copy no longer receives events after this.

## 4. Check it

1. Open the Vercel address and choose **Connect GitHub**.
2. On **Repositories**, choose **Refresh from GitHub**. This starts no reviews.
3. Open a small pull request. A review comment should appear.

If it does not, look at **Advanced > Recent Deliveries** in the GitHub App
settings, then at the logs in Render.

## Back up

Copy the database's **External Database URL** from Render, allow your own IP
address under **Access Control**, then run:

```bash
pg_dump "<external database url>" --format=custom --file=preglance.dump
```

Keep the file private: it contains encrypted GitHub tokens and review content.

## Notes

- Rate limits count requests per proxy, so visitors who arrive through Vercel
  share one allowance (300 requests a minute, 30 for sign-in). Raise
  `RATE_LIMIT_MAX` and `AUTH_RATE_LIMIT_MAX` in Render if people see
  "Too many requests".
- To leave the free plan, change the instance type of `preglance-api` and
  `preglance-db` in Render. Your data stays. Update `plan` in `render.yaml` to
  match.
