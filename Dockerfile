FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-fund --no-audit
COPY src/ ./src/
RUN npm run build

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit && npm cache clean --force
COPY src/ ./src/
COPY --from=0 /app/dist/browser.js ./dist/browser.js
ENV NODE_ENV=production
EXPOSE 8787
ENTRYPOINT ["node","src/cli.ts"]
CMD ["serve","--data-dir","/data/inf8n","--host","0.0.0.0"]
