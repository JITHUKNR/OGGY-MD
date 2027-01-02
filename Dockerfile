FROM node:22-alpine
RUN apk add --no-cache \
    git \
    curl \
    ca-certificates \
    ffmpeg \
    libwebp-tools \
    python3 \
    make \
    g++ \
 && curl -sSL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp" -o /usr/local/bin/yt-dlp \
 && chmod a+rx /usr/local/bin/yt-dlp
WORKDIR /rgnk
COPY . .
RUN mkdir -p temp
ENV TZ=Asia/Kolkata
RUN npm install -g --force yarn pm2
RUN yarn install
CMD ["npm", "start"]
