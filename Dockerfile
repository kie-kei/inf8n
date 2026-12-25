FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS base
WORKDIR /app
COPY package.json package-lock.json ./

FROM base AS client
RUN npm ci --ignore-scripts --no-fund --no-audit
COPY src/ ./src/
RUN npm run build

FROM base
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit && npm cache clean --force
COPY src/ ./src/
COPY --from=client /app/dist/browser.js ./dist/browser.js
RUN chmod 755 /app/src/app/admin.ts && ln -s /app/src/app/admin.ts /usr/local/bin/inf8n
ENV NODE_ENV=production
EXPOSE 8787
ENTRYPOINT ["node","src/cli.ts"]
CMD ["serve","--data-dir","/data/inf8n","--host","0.0.0.0"]
