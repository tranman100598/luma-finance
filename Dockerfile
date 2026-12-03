FROM node:25-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY public ./public
ENV NODE_ENV=production
ENV PORT=3456
ENV LUMA_DATA_DIR=/app/data
VOLUME ["/app/data"]
EXPOSE 3456
CMD ["node", "server/index.js"]
