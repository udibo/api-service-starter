# Builds this API into an image that serves it on port 8011 as the unprivileged
# `deno` user.
#
# Configuration comes from the environment at run time, never from the image:
# `.dockerignore` keeps `.env` and `.env.local` out, so a value you forget to
# set fails the boot instead of silently falling back to a development default.
#
# It runs `serve:prod`'s command with `--cached-only`, from the dependencies the
# build installed, so starting a container never contacts a package registry.
#
# Apply migrations as a release step, not on boot:
#   docker run --rm -e DATABASE_URL=… <image> deno task db:migrate
# Run the reporting bot from the same image:
#   docker run --rm -e UDIBO_ISSUER=… -e UDIBO_BOT_CLIENT_ID=… \
#     -e UDIBO_BOT_CLIENT_SECRET=… <image> deno run -P=report report.ts <report-id>
FROM denoland/deno:2.9.7

WORKDIR /app
RUN chown deno:deno /app
USER deno
COPY --chown=deno:deno . .

RUN deno install && deno task build && deno install --entrypoint main.ts

EXPOSE 8011
ENV DENO_SERVE_ADDRESS=tcp:0.0.0.0:8011 \
    OTEL_DENO=true \
    OTEL_SERVICE_NAME=api-service
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["deno", "eval", "const r = await fetch('http://127.0.0.1:8011/healthz'); Deno.exit(r.ok ? 0 : 1)"]
CMD ["deno", "run", "--cached-only", "-P=serve", "main.ts"]
