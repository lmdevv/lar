# Upgrade a side

`$S upgrade [--side S] --image IMG` recreates a side's container from another image on the same
data, as an owner updates Lar; open pages keep the build they loaded, so this is how to check what
an open tab does across an update.

- **Images.** Build each with plain `docker build -f deploy/image/Dockerfile -t <name> .` from
  the checkout it should hold, without the `media.verify.run` label: `down` deletes every image
  labelled with its run and side, under every tag. Start with `up --image <first>`, and remove both
  images yourself when you're done.
- **Another release.** In a second worktree, `scripts/set-release.sh 0.99.0` stamps every
  manifest with that version, so the image built there reports it.
