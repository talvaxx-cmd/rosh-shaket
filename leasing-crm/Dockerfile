FROM oven/bun:1.2-alpine
WORKDIR /app
COPY server.ts index.html ./
ENV NODE_ENV=production
EXPOSE 3000
CMD ["bun", "server.ts"]
