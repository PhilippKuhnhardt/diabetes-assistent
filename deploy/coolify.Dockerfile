# Coolify deploys this file instead of building the app on the server: GitHub
# Actions builds the image (with the Rust core) for every commit on main, pushes
# it to GHCR and then asks Coolify to deploy, so the server only pulls it.
# Coolify passes the deployed commit as SOURCE_COMMIT ("Include Source Commit
# in Build" must be on). See README.md, "Deploying on Coolify".
ARG IMAGE=ghcr.io/philippkuhnhardt/diabetes-assistent
ARG SOURCE_COMMIT
FROM ${IMAGE}:${SOURCE_COMMIT}
