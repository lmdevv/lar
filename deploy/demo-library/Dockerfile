# The demo library: the movies demo library (six films, the four-version "[movies] Feature Test",
# Caminandes, and Pioneer One, about 6.9 GB), the HDR demo library (Sol Levante in 4K HDR10 HEVC
# and 1080p HDR10 AV1, about 0.75 GB), and the music demo library (five albums, about 520 MB) in one
# data-only image, under Movies, Shows, and Music. It holds no OS and runs nothing. Mount it
# read-only where the server reads libraries (Docker 28 or later), then add /media/library/Movies
# and /media/library/Shows:
#
#   docker run ... --mount type=image,source=ghcr.io/lmdevv/media-demo-library:v2,target=/media/library ...
#
# docs/demo-library.md has the compose form and the credits. scripts/build-demo-library.sh builds
# it, and the Demo library workflow publishes it once every source is pinned by digest.
FROM ghcr.io/lmdevv/music-demo-library:v1@sha256:f62a095b34212379307a6c298588cec3461498b083d805c2922ec1b20480eddb AS music
FROM ghcr.io/lmdevv/hdr-demo-library:v1@sha256:2be73fadaa79292acde1eeaaee9f4597ce269e8cb98bc4ccb8a58bb1205de5d9 AS hdr
FROM ghcr.io/lmdevv/movies-demo-library:v1@sha256:27fe29bb32af3f06e57de70c3453ac36f347ff171c143681a23bf954f353a43b
LABEL org.opencontainers.image.title="Lar demo library" \
  org.opencontainers.image.description="Creative Commons films, shows, and music for Lar demos and tests" \
  org.opencontainers.image.source="https://github.com/lmdevv/media" \
  org.opencontainers.image.licenses="CC-BY-2.5 AND CC-BY-3.0 AND CC-BY-4.0 AND CC-BY-SA-3.0 AND CC-BY-SA-4.0"
COPY --from=hdr ["/CREDITS.md", "/Movies/Sol Levante (2020)/movie.nfo", "/Movies/Sol Levante (2020)/poster.jpg", "/Movies/Sol Levante (2020)/fanart.jpg", "/Movies/Sol Levante (2020)/"]
COPY --from=hdr ["/Movies/Sol Levante (2020)/Sol Levante (2020) {edition-4K HDR10}.mkv", "/Movies/Sol Levante (2020)/"]
COPY --from=hdr ["/Movies/Sol Levante (2020)/Sol Levante (2020) {edition-1080p HDR10 AV1}.mp4", "/Movies/Sol Levante (2020)/"]
COPY --from=music /CREDITS.md /Music/
COPY --from=music ["/raymundo mendoza/translations ep", "/Music/raymundo mendoza/translations ep/"]
COPY --from=music ["/Dadive/Frightening Freighters EP", "/Music/Dadive/Frightening Freighters EP/"]
COPY --from=music ["/Doc & Lena Selyanina/Cosmic Lullabies", "/Music/Doc & Lena Selyanina/Cosmic Lullabies/"]
COPY --from=music ["/Doc & Lena Selyanina/Vienna Blue", "/Music/Doc & Lena Selyanina/Vienna Blue/"]
COPY --from=music ["/Andy G. Cohen/Prisma", "/Music/Andy G. Cohen/Prisma/"]
