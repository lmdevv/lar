# The HDR demo library: Sol Levante (2020) in two versions, 4K HDR10 HEVC and 1080p HDR10 AV1, from
# `scripts/demo-library.sh --set hdr`, with its NFO, artwork, and CREDITS.md, about 0.75 GB in a
# data-only image. It holds no OS and runs nothing. deploy/demo-library/Dockerfile copies it into
# the demo library; scripts/build-hdr-demo-library.sh builds and publishes it, and the HDR demo
# library workflow checks it.
#
# One layer per version, so a pull downloads them in parallel and resumes each.
FROM scratch
LABEL org.opencontainers.image.title="Lar HDR demo library" \
  org.opencontainers.image.description="Netflix's Sol Levante in 4K HDR10 HEVC and 1080p HDR10 AV1, for Lar demos and tests" \
  org.opencontainers.image.source="https://github.com/lmdevv/media" \
  org.opencontainers.image.licenses="CC-BY-4.0"
COPY CREDITS.md /
COPY ["Movies/Sol Levante (2020)/movie.nfo", "Movies/Sol Levante (2020)/poster.jpg", "Movies/Sol Levante (2020)/fanart.jpg", "/Movies/Sol Levante (2020)/"]
COPY ["Movies/Sol Levante (2020)/Sol Levante (2020) {edition-4K HDR10}.mkv", "/Movies/Sol Levante (2020)/"]
COPY ["Movies/Sol Levante (2020)/Sol Levante (2020) {edition-1080p HDR10 AV1}.mp4", "/Movies/Sol Levante (2020)/"]
