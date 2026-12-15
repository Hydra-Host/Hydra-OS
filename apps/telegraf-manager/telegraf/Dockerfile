# syntax=docker/dockerfile:1

FROM telegraf:1.40.3@sha256:2958e3cbdc22d702ebd4a1e2db004c564f52a866551a65817eea26011407ea66

COPY --chmod=0755 apps/telegraf-manager/telegraf/start-telegraf.sh /usr/local/bin/start-telegraf

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/start-telegraf"]
CMD []
