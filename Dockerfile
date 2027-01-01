FROM node:20-slim

ENV NODE_ENV=production \
    DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server.mjs decoy.mjs decoy-max.js decoy-plan.mjs decoy-plan.js decoy-v2.mjs ./

ENV PORT=8080
EXPOSE 8080

CMD ["node", "server.mjs"]
