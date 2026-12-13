# Abhimanyu — Unified Health Stack

Full-stack healthcare app: Express 5 + Socket.IO backend (`backened/`) and a
React 19 + Vite frontend (`fronted/`).

The stack is containerized with Docker Compose:

| Service  | Image                    | Host port | Purpose                                            |
| -------- | ------------------------ | --------- | -------------------------------------------------- |
| frontend | `abhimanyu-frontend`     | `8080`    | nginx serving the built SPA + proxying the backend |
| backend  | `abhimanyu-backend`      | `5000`    | Express API + Socket.IO (chat, WebRTC signalling)  |

The browser only talks to **one origin** (`http://localhost:8080`). nginx
proxies `/api/` and `/socket.io/` (including the WebSocket upgrade) to the
backend container, so there is no CORS or hard-coded backend URL to configure.

## Prerequisites

- Docker Desktop (or Docker Engine + Compose v2)
- A `backened/.env` file with the backend secrets:

```env
PORT=5000
MONGO_URI=mongodb+srv://...
JWT_SECRET=...
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
EMAIL_USER=...
EMAIL_PASS=...
CLOUDINARY_CLOUD_NAME=...
CLOUDINARY_API_KEY=...
CLOUDINARY_API_SECRET=...
OTP_SECRET=...
```

`backened/.env` is passed to the container with `env_file` and is excluded from
the image by `backened/.dockerignore`, so secrets are never baked in.

## Run

```bash
docker compose up -d --build
```

Then open <http://localhost:8080>.

Useful commands:

```bash
docker compose ps                 # status + health
docker compose logs -f backend    # API / socket / Mongo logs
docker compose logs -f frontend   # nginx access + proxy errors
docker compose down               # stop and remove containers
docker compose down -v            # also delete the uploads volume
docker compose up -d --build      # rebuild after code changes
```

## Verify

```bash
curl http://localhost:8080/health
# {"success":true,"status":"ok",...}

curl "http://localhost:8080/api/doctors/get-doctors?limit=1"
# {"status":"success",...}
```

`docker compose ps` should show both containers as `healthy`.

## Configuration

| Variable        | Default | Description                                    |
| --------------- | ------- | ---------------------------------------------- |
| `FRONTEND_PORT` | `8080`  | Host port for the nginx-served app             |
| `BACKEND_PORT`  | `5000`  | Host port for direct API/socket access         |
| `CLIENT_URL`    | localhost + `:8080`/`:3000` origins | Extra CORS origins |

Override them in a root `.env` file next to `docker-compose.yml`:

```env
FRONTEND_PORT=80
BACKEND_PORT=5001
```

The frontend build uses `VITE_API_BASE=/api` (set as a build arg in
`docker-compose.yml`), which is what makes the app same-origin. On localhost
the same origin also serves `/socket.io` through nginx.

| Frontend build var  | Default (production)                   | Description                                  |
| ------------------- | --------------------------------------- | -------------------------------------------- |
| `VITE_API_BASE`     | `/api`                                  | API base. Use `/api` for a same-origin proxy |
| `VITE_SOCKET_URL`   | `https://abhimanyu-vm6l.vercel.app`     | Socket.IO/realtime host for the deployed SPA |

Do **not** set the old `VITE_API_URL` variable in the Vercel dashboard: a
stale value can point the app at a deleted deployment. `VITE_API_BASE` is the
supported override and `/api` is proxied by `fronted/vercel.json`.

## Vercel deployment

`fronted/vercel.json` rewrites `/api/*` to the live backend, so the browser
talks to one origin and CORS is a non-issue.

**Important: Vercel serverless functions cannot keep a Socket.IO connection
alive.** The handshake succeeds but follow-up polling requests return `400`
("Session ID unknown"), so live chat and incoming-call notifications silently
never arrive on the deployed site. REST (appointments, login, doctors) works
fine on Vercel.

### Realtime on Render (free, always-on)

`render.yaml` in the repo root deploys `backened/` as a Render web service
with WebSockets enabled:

1. Render Dashboard → **New → Blueprint** → pick this repository.
2. Fill the secret env vars. `MONGO_URI` and `JWT_SECRET` **must be exactly
   the same values** as the Vercel backend (see `backened/.env`), otherwise
   tokens from `/api/auth/login` fail Socket.IO auth with
   `Authentication error`.
3. Copy the service URL (`https://<name>.onrender.com`).
4. Vercel → frontend project → Settings → Environment Variables →
   `VITE_SOCKET_URL=https://<name>.onrender.com` → **Redeploy** (the value is
   baked into the build, so a normal refresh is not enough).
5. Make sure `https://fronted-vznl.vercel.app` is allowed by CORS
   (`backened/src/config/cors.js`) — it is by default.

Render's free plan sleeps after ~15 minutes idle; the first connection after
that can take ~30 seconds to wake up.
## Notes

- **Uploads** are persisted in the `backend_uploads` named volume at
  `/app/src/uploads`, so report files survive container rebuilds.
- **Video calls** use public STUN servers only. On restrictive networks, add a
  TURN server to `ICE_SERVERS` in `fronted/components/LiveConsultation.jsx`
  and rebuild the frontend image.
- **MongoDB Atlas** connectivity is retried in the background; `/health` is
  always up, while `/ready` reports DB state.
- The backend also listens directly on <http://localhost:5000> for debugging.

## Local development (without Docker)

```bash
# terminal 1
cd backened && npm install && npm run dev

# terminal 2
cd fronted && npm install && npm run dev
```

The dev server runs on <http://localhost:3000> and talks to the API at
`http://localhost:5000/api`.
