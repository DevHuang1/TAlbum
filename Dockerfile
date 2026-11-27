FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY server.mjs index.html album.js styles.css ./
COPY assets ./assets
USER node
EXPOSE 8765
CMD ["node", "server.mjs"]
