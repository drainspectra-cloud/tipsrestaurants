FROM node:24-alpine
WORKDIR /app
COPY . .
ENV PORT=3000
ENV DATA_DIR=/data
RUN mkdir -p /data
EXPOSE 3000
CMD ["node", "server.js"]
