# syntax=docker/dockerfile:1
# A self-contained demo of the API with mock data, for free hosts (Render, see ../../render.yaml):
# the GraphQL server, the app's web build at /, and a MariaDB seeded from deploy/seed.sql.gz
# (the backend's fixture data). The database starts from the seed on every boot.
# Build from the repository root: docker build -f graphql/deploy/Dockerfile .

FROM node:24-slim AS api
WORKDIR /app
COPY graphql/package.json graphql/package-lock.json graphql/prisma.config.ts ./
COPY graphql/prisma ./prisma
RUN npm ci
COPY graphql/tsconfig.json ./
COPY graphql/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-slim AS web
WORKDIR /app
COPY app/package.json app/package-lock.json ./
RUN npm ci --legacy-peer-deps
COPY app ./
# Same origin as the API: the web app calls /graphql on the host it was loaded from.
RUN EXPO_PUBLIC_GRAPHQL_URL=/graphql npx expo export -p web --output-dir /web

FROM mariadb:12.3 AS db
COPY graphql/deploy/my.cnf /etc/mysql/conf.d/zz-demo.cnf
COPY graphql/deploy/seed.sql.gz /tmp/seed.sql.gz
RUN set -eu; \
    rm -rf /var/lib/mysql/*; mkdir -p /run/mysqld; chown mysql:mysql /run/mysqld /var/lib/mysql; \
    mariadb-install-db --user=mysql --datadir=/var/lib/mysql --skip-test-db > /dev/null; \
    mariadbd --user=mysql --skip-networking & \
    for i in $(seq 60); do mariadb-admin ping --silent && break; sleep 1; done; \
    mariadb -e "CREATE DATABASE bewelcome; \
      CREATE USER 'bewelcome'@'localhost' IDENTIFIED BY 'bewelcome'; \
      CREATE USER 'bewelcome'@'%' IDENTIFIED BY 'bewelcome'; \
      GRANT ALL ON bewelcome.* TO 'bewelcome'@'localhost'; GRANT ALL ON bewelcome.* TO 'bewelcome'@'%';"; \
    zcat /tmp/seed.sql.gz | mariadb bewelcome; \
    mariadb-admin shutdown; wait; rm /tmp/seed.sql.gz

FROM mariadb:12.3
COPY --from=node:24-slim /usr/local/bin/node /usr/local/bin/node
COPY graphql/deploy/my.cnf /etc/mysql/conf.d/zz-demo.cnf
COPY --from=db --chown=mysql:mysql /var/lib/mysql /var/lib/mysql
RUN useradd --system --create-home app && mkdir -p /run/mysqld /srv/data/user/avatars \
    && chown mysql:mysql /run/mysqld && chown -R app:app /srv/data
WORKDIR /app
COPY --from=api /app/node_modules ./node_modules
COPY --from=api /app/dist ./dist
COPY graphql/package.json ./
COPY --from=web /web /srv/web
COPY graphql/deploy/start.sh /usr/local/bin/start-demo
ENV NODE_ENV=production \
    PORT=10000 \
    DATABASE_URL=mysql://bewelcome:bewelcome@127.0.0.1:3306/bewelcome?connection_limit=5 \
    ROX_DATA_DIR=/srv/data \
    WEB_DIR=/srv/web \
    EXPO_PUSH=off
EXPOSE 10000
ENTRYPOINT []
CMD ["/usr/local/bin/start-demo"]
