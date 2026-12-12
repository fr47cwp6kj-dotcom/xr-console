FROM node:22-alpine

WORKDIR /app

COPY package.json config.default.json server.mjs ./
COPY lib ./lib
COPY scripts ./scripts
COPY public ./public

RUN mkdir -p /app/data && chmod 755 /app/data

ENV NODE_ENV=production
ENV PORT=3847

EXPOSE 3847

VOLUME ["/app/data"]

CMD ["node", "server.mjs"]
