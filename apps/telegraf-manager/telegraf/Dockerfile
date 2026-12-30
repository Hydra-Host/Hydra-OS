# syntax=docker/dockerfile:1

FROM telegraf:1.40.4-alpine@sha256:cf86d98a43dc341ef551f0ed9e7d0e77363ef8be1de2fb6de4fb4103fb415da1

RUN apk upgrade --no-cache && \
    deluser telegraf && delgroup ping && \
    addgroup -S -g 999 telegraf && \
    adduser -S -D -H -h /home/telegraf -s /sbin/nologin -u 999 -G telegraf telegraf && \
    chown -R telegraf:telegraf /etc/telegraf

COPY --chmod=0755 apps/telegraf-manager/telegraf/start-telegraf.sh /usr/local/bin/start-telegraf

ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/start-telegraf"]
CMD []
