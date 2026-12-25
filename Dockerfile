FROM node:22-alpine

ENV NODE_ENV=production
ENV TZ=Asia/Jerusalem

RUN apk add --no-cache tzdata

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY config ./config
COPY src ./src

RUN mkdir -p /app/data && chown -R node:node /app
USER node

CMD ["node", "src/index.mjs"]
