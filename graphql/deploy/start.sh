#!/bin/sh
# Starts the seeded MariaDB, then the API (which also serves the web app).
set -eu
mariadbd --user=mysql &
for i in $(seq 60); do
  mariadb-admin ping --silent 2>/dev/null && break
  sleep 1
done
# Render gives the service's own address; avatar links point there.
export PUBLIC_URL="${PUBLIC_URL:-${RENDER_EXTERNAL_URL:-http://localhost:$PORT}}"
exec setpriv --reuid=app --regid=app --init-groups node /app/dist/server.js
