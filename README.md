# LastBiteBackend

Node.js + Express + SQLite backend for **LastBite** — a surplus food rescue platform connecting local bakeries, cafes, and restaurants (**LastBite Partner**) with nearby customers (**LastBite**).

## Tech Stack

- **Runtime**: Node.js (uses built-in `node:sqlite` `DatabaseSync`)
- **Framework**: Express 5
- **Security**: `helmet`, `cors`, `express-rate-limit`, `x-api-key` header authentication
- **Database**: SQLite (`lastbite.db`, or `/data/lastbite.db` in production)

## API Endpoints

All `/api/*` routes require the `x-api-key` header matching `MOBILE_API_KEY`.

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/drops` | Fetch all active flash drops (`QuantityLeft > 0`) |
| `POST` | `/api/drops` | Publish a new surplus flash drop |
| `PATCH` | `/api/drops/:id` | Update `QuantityLeft` stock for a drop |

## Local Development

1. Configure `.env` in `LastBiteBackend/`:
   ```env
   DB_FILE=lastbite.db
   PORT=3000
   MOBILE_API_KEY=your_super_secret_random_string_12345
   ```
2. Install dependencies and start the server:
   ```bash
   npm install
   node server.js
   ```

## Deployment (Fly.io)

Configured with `Dockerfile` (`node:24-alpine`) and `fly.toml` mounting a persistent volume (`lastbite_data`) at `/data`:

```bash
fly volumes create lastbite_data --size 1 --region sin
fly secrets set DB_FILE=/data/lastbite.db MOBILE_API_KEY=your_super_secret_random_string_12345
fly deploy
```
