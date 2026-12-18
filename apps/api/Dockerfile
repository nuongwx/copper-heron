FROM node:26-alpine AS build
RUN npm install --global pnpm@12.29.0
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY packages/contract/package.json packages/contract/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY packages/contract packages/contract
COPY apps/api apps/api
COPY apps/web apps/web
RUN pnpm -r build
RUN pnpm deploy --filter @app/api --prod /deploy

FROM node:26-alpine
WORKDIR /app
COPY --from=build /deploy ./
COPY --from=build /workspace/apps/web/dist ./web
USER node
EXPOSE 3000 9464
CMD ["node", "--import", "./dist/telemetry/preload.js", "dist/main.js"]
