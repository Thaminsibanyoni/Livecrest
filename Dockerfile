# Livecrest server for Railway. ffmpeg takes the sound out of the live stream for standard tickets.
FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server ./server
COPY public ./public
COPY scripts ./scripts
RUN node scripts/photos.js
USER node
CMD ["node", "server/index.js"]
