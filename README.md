# Aurora Trades (Persistent)

## Render setup (required for saving accounts)

1. In Render: New → PostgreSQL (free)
2. Copy the "Internal Database URL"
3. On your Web Service → Environment → Add:
   Key: DATABASE_URL
   Value: (paste the Internal Database URL)
4. Start Command: node server.js
5. Build Command: yarn install
6. Redeploy

Without DATABASE_URL, accounts are wiped when the free server sleeps.
