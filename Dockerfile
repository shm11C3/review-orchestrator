# Self-hosted review-orchestrator App server (spec §18). Runs anywhere Node runs.
# Build: docker build -t review-orchestrator .
# Run:   docker run --env-file .env.review-orchestrator -p 3000:3000 review-orchestrator
FROM node:24-slim
WORKDIR /app
# The bundle has no runtime dependencies.
COPY dist/server.js ./server.js
ENV NODE_ENV=production PORT=3000
USER node
EXPOSE 3000
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server.js"]
