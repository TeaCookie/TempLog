# TempLog

TempLog is an installable web app for recording cooler and freezer temperatures.

## Run locally

Install Docker Desktop, then start the app and its local Postgres database with:

```sh
docker compose up --build
```

Open [http://localhost:5173](http://localhost:5173). The page checks the API and database connection. Stop the app with `Ctrl+C`.

The API is available at `http://localhost:3001`; `GET /api/health` checks the Postgres connection. Local database credentials are only for development and must not be reused in deployed environments.
