# The Serve config is baked in, not mounted, so deployments don't depend on
# the repository still being on the server at runtime (Coolify removes it).
FROM tailscale/tailscale:v1.106.6
COPY serve.json /config/serve.json
