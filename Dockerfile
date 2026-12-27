FROM node:22-alpine
WORKDIR /app
RUN apk add --no-cache git python3 make g++
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
ENV NODE_ENV=production PORT=3000 DATA_DIR=/app/data
EXPOSE 3000
CMD ["npm","start"]
