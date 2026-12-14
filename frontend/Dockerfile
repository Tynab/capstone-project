# Base image chốt theo digest (xem backend/Dockerfile); Dependabot cập nhật.
FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .

# Đường dẫn TƯƠNG ĐỐI: request /api đi qua chính nginx của container này rồi
# được proxy sang backend, nên bundle không phụ thuộc tên miền nào.
# Vite nhúng biến VITE_* lúc build -> phải truyền bằng build-arg (trước đây là
# REACT_APP_API_URL của CRA).
ARG VITE_API_URL=/api
ENV VITE_API_URL=$VITE_API_URL
RUN npm run build

FROM nginx:1.31.11-alpine@sha256:25a0ee122bb000ec1286aa01f6dd34c8e01fb1a2c730e723398c513093cdc2c8
COPY nginx.conf /etc/nginx/conf.d/default.conf
# Vite xuất ra dist/ (CRA xuất ra build/).
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1/ || exit 1
