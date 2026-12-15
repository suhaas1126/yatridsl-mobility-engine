FROM node:24-alpine
WORKDIR /app
COPY package.json tsconfig.json ./
COPY spec ./spec
COPY src ./src
RUN node src/dsl/cli.ts
EXPOSE 8080
CMD ["node", "src/main.ts"]
