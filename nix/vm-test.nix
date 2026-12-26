#   nix build .#checks.x86_64-linux.vm -L
#
# After a change to deploy/convex-backend.image, update `imageHashes` with
#   nix run nixpkgs#nix-prefetch-docker -- --image-name <name> --image-digest <digest> --arch amd64
# (and --arch arm64).
{
  lib,
  testers,
  dockerTools,
  stdenv,
  module,
}:
let
  pinned = lib.fileContents ../deploy/convex-backend.image;
  parts = builtins.match "([^:@]+):([^@]+)@(sha256:[0-9a-f]+)" pinned;
  imageName = builtins.elemAt parts 0;
  imageTag = builtins.elemAt parts 1;
  imageDigest = builtins.elemAt parts 2;

  imageHashes = {
    x86_64-linux = "sha256-eLkV9+hlHkBkbF9bag8e2nB4m5GEuH7niOh09q02u1U=";
    aarch64-linux = "sha256-Mb/uNkGVLPeuOmeUXrUyzOnGg4OGNBem0Du3qlLb+WU=";
  };

  convexImage = dockerTools.pullImage {
    inherit imageName imageDigest;
    hash = imageHashes.${stdenv.hostPlatform.system};
    finalImageName = imageName;
    finalImageTag = imageTag;
  };

  # A fresh install; `services` adds to its options.
  install =
    services:
    { pkgs, ... }:
    {
      imports = [ module ];

      environment.systemPackages = [ pkgs.jq ];

      virtualisation = {
        memorySize = 4096;
        cores = 4;
        diskSize = 8192;
        # The loaded image has no registry digest, so the container runs it by name and tag.
        oci-containers.containers.lar-core-convex = {
          imageFile = convexImage;
          pull = "never";
        };
      };

      systemd.tmpfiles.rules = [ "d /srv/media/movies 0755 root root -" ];

      services.lar = {
        enable = true;
        libraryDirs = [ "/srv/media/movies" ];
        convexImage = "${imageName}:${imageTag}";
        tmdb.enable = false;
        updateCheck.enable = false;
      }
      // services;
    };
in
testers.runNixOSTest {
  name = "lar";

  nodes = {
    machine = install {
      streamIdleSeconds = 30;
      extraEnvironment.LIBVA_DRIVER_NAME = "iHD";
    };
    # Root makes no folder inside the service user's state folder, so the service user makes
    # backupDir and the folder on the way to it. The photos are in a place of their own.
    nested = install {
      backupDir = "/var/lib/lar/server/custom/backups";
      photosDir = "/var/lib/lar-photos";
    };
  };

  testScript = ''
    import json

    def health():
        return json.loads(machine.succeed("curl -fsS http://127.0.0.1:8080/api/health"))

    # Reads the whole body before checking it: `curl | grep -q` fails under pipefail when grep
    # exits at its first match and curl is still writing (exit code 23).
    def page(url):
        return machine.succeed(f"curl -fsS {url}")

    def wait_connected(node=machine):
        node.wait_until_succeeds(
            "curl -fsS http://127.0.0.1:8080/api/health | grep -q '\"backend\":\"connected\"'",
            timeout=600,
        )

    def folders_log(node=machine):
        return node.succeed(
            "journalctl -o cat _SYSTEMD_INVOCATION_ID=$(systemctl show -p InvocationID --value lar-server-folders.service)"
        )

    def start_refused(node=machine):
        status, _ = node.execute("systemctl start lar-server.service")
        assert status != 0, "the media service started"
        node.fail("systemctl is-active lar-server.service")
        log = folders_log(node)
        print(log)
        node.succeed("systemctl reset-failed")
        return log

    # The command the check prints for folders of another owner, without its `sudo`.
    def printed_fix(log):
        return [
            line.removeprefix("lar-server-folders: sudo ")
            for line in log.splitlines()
            if line.startswith("lar-server-folders: sudo find")
        ]

    def fix_for(*folders):
        return (
            f"find {' '.join(folders)} -xdev \\( -type d -o -links 1 \\) -execdir chown -h lar-server:lar-server {{}} +"
        )

    start_all()

    nested_dirs = [
        "/var/lib/lar/server",
        "/var/lib/lar/server/custom",
        "/var/lib/lar/server/custom/backups",
    ]

    def nested_owners():
        for path in nested_dirs:
            found = nested.succeed(f"stat -c '%U:%G %a' {path}").strip()
            assert found == "lar-server:lar-server 700", f"{path} is {found}"

    with subtest("a fresh install with backupDir inside the state folder starts"):
        nested.wait_for_unit("lar-server.service", timeout=900)
        wait_connected(nested)
        nested_owners()

    with subtest("the command the check names for a missing backupDir makes every missing folder the service user's"):
        # Another owner's folder elsewhere stops the check before it makes anything.
        nested.succeed("systemctl stop lar-server.service")
        nested.succeed(f"rm -rf {nested_dirs[1]} && chown 9999:9999 /var/cache/lar/transcode")
        log = start_refused(nested)
        fix = f"install -d -m 700 -o lar-server -g lar-server {nested_dirs[1]} {nested_dirs[2]}"
        assert f"refusing to start: {nested_dirs[2]} is missing; make it with: sudo {fix}" in log, log
        nested.succeed(fix)
        nested_owners()
        nested.succeed("chown lar-server:lar-server /var/cache/lar/transcode")
        nested.succeed("systemctl start lar-server.service")
        nested.wait_for_unit("lar-server.service")
        wait_connected(nested)

    with subtest("one repair covers the state folder and the backupDir in it, and photosDir in its own place"):
        photos = "/var/lib/lar-photos"
        assert nested.succeed(f"stat -c '%U:%G %a' {photos}").strip() == "lar-server:lar-server 700"
        # The backups are there, then missing, as in an upgrade that adds a folder.
        for change in ["true", f"rm -rf {nested_dirs[1]}"]:
            nested.succeed("systemctl stop lar-server.service")
            nested.succeed(f"{change} && chown -R 9999:9999 {nested_dirs[0]} {photos}")
            log = start_refused(nested)
            assert "refusing to start: /" not in log, log
            commands = printed_fix(log)
            assert commands == [fix_for(photos, nested_dirs[0])], commands
            nested.succeed(commands[0])
            nested.succeed("systemctl start lar-server.service")
            nested.wait_for_unit("lar-server.service")
            wait_connected(nested)
            nested_owners()
        nested.shutdown()

    machine.wait_for_unit("podman-lar-core-convex.service")
    machine.wait_until_succeeds("curl -fsS http://127.0.0.1:3210/version", timeout=300)
    machine.wait_for_unit("lar-proxy.service")
    machine.wait_for_unit("lar-server.service", timeout=900)

    with subtest("the media service signs in to the core"):
        wait_connected()
        print(health())

    with subtest("one address serves every path"):
        assert machine.succeed("curl -fsS http://127.0.0.1:8080/convex/instance_name").strip() == "core"
        machine.succeed("curl -fsS http://127.0.0.1:8080/api/health")
        assert "<title>Lar</title>" in page("http://127.0.0.1:8080/")
        assert "<title>Lar</title>" in page("http://127.0.0.1:8080/people")
        assert "<title>Lar Movies</title>" in page("http://127.0.0.1:8080/movies/")
        assert "/movies/assets/" in page("http://127.0.0.1:8080/movies/some/client/route")
        assert "<title>Lar Music</title>" in page("http://127.0.0.1:8080/music/")
        assert "/music/assets/" in page("http://127.0.0.1:8080/music/albums/some-album")
        assert "<title>Lar Photos</title>" in page("http://127.0.0.1:8080/photos/")
        assert "/photos/assets/" in page("http://127.0.0.1:8080/photos/some/client/route")
        status, jwks = machine.execute("curl -fsS http://127.0.0.1:8080/convex/.well-known/jwks.json")
        assert status != 0 or "keys" not in jwks

    with subtest("options reach the service"):
        environ = machine.succeed(
            "tr '\\0' '\\n' < /proc/$(systemctl show -p MainPID --value lar-server)/environ"
        )
        assert "STREAM_IDLE_SECONDS=30" in environ, environ
        assert "LIBVA_DRIVER_NAME=iHD" in environ, environ
        assert "LIBRARY_ROOTS=/srv/media/movies" in environ, environ
        assert "PHOTOS_DIR=/var/lib/lar/server/photos\n" in environ, environ
        assert "CONVEX_URL=http://127.0.0.1:3210" in environ, environ
        assert "CONVEX_PUBLIC_URL=http://localhost:8080/convex" in environ, environ

    with subtest("the module makes its folders, root's or the service user's, and no tmpfiles rule does"):
        modes = {
            "/var/lib/lar": "root 711",
            "/var/lib/lar/core": "root 711",
            "/var/lib/lar/core/convex": "root 700",
            "/var/lib/lar/core/secrets": "root 700",
            "/var/lib/lar/server": "lar-server 700",
            "/var/lib/lar/server/photos": "lar-server 700",
            "/var/lib/lar/core/backups": "lar-server 700",
            "/var/cache/lar": "root 755",
            "/var/cache/lar/transcode": "lar-server 700",
        }
        for path, expected in modes.items():
            found = machine.succeed(f"stat -c '%U %a' {path}").strip()
            assert found == expected, f"{path} is {found}, not {expected}"
        machine.fail("systemd-tmpfiles --cat-config | grep -E '/var/lib/lar|/var/cache/lar'")

    with subtest("secrets stay private"):
        machine.succeed("[ \"$(stat -c '%U %a' /run/lar-server/media.env)\" = 'lar-server 600' ]")
        machine.succeed("[ \"$(stat -c '%U %a' /var/lib/lar/core/backups)\" = 'lar-server 700' ]")
        machine.succeed("[ \"$(stat -c '%U %a' /var/lib/lar/core/secrets/media-service-key)\" = 'root 600' ]")
        machine.succeed("grep -q '^LAR_TICKET_KEYS=.' /run/lar-server/media.env")
        machine.succeed(
            "[ \"$(sed -n 's/^LAR_SERVICE_API_KEY=//p' /run/lar-server/media.env)\" = "
            "\"$(cat /var/lib/lar/core/secrets/media-service-key)\" ]"
        )
        machine.fail("journalctl -u lar-server.service | grep -qF -f /var/lib/lar/core/secrets/media-service-key")
        machine.succeed("[ \"$(stat -c '%U' /proc/$(systemctl show -p MainPID --value lar-server))\" = lar-server ]")
        machine.fail(
            "tr '\\0' '\\n' < /proc/$(systemctl show -p MainPID --value lar-server)/cmdline | grep -q 'KEY\\|SECRET'"
        )

    with subtest("the Convex instance secret is on no command line"):
        # Every command here names the secret's file, never the secret: `grep -f` reads it.
        secret = "/var/lib/lar/core/convex/credentials/instance_secret"
        machine.succeed(f"grep -qxE '[0-9a-f]{{64}}' {secret}")
        assert machine.succeed(f"stat -c %a {secret} $(dirname {secret})").split() == ["600", "700"]
        machine.succeed(f"! grep -sqaF -f {secret} /proc/[0-9]*/cmdline")
        machine.succeed(
            "tr '\\0' ' ' < /proc/$(pgrep -f convex-local-backend | head -n 1)/cmdline"
            " | grep -qF -- '--instance-secret @ARGV_SECRET_FILE'"
        )
        # The setup's admin key came through the shim: the core is deployed and configured.
        machine.succeed("[ -s /var/lib/lar/core/version ]")

    with subtest("the library is read-only to the service"):
        machine.fail(
            "nsenter -t $(systemctl show -p MainPID --value lar-server) -m touch /srv/media/movies/written"
        )

    with subtest("a restart signs in again with the same service key"):
        key = machine.succeed("cat /var/lib/lar/core/secrets/media-service-key")
        machine.succeed("systemctl restart lar-server.service")
        machine.wait_for_unit("lar-server.service")
        wait_connected()
        assert machine.succeed("cat /var/lib/lar/core/secrets/media-service-key") == key

    with subtest("a lost service key is issued again to the same principal"):
        service = machine.succeed("cat /var/lib/lar/core/secrets/media-service-id")
        machine.succeed("rm /var/lib/lar/core/secrets/media-service-key")
        machine.succeed("systemctl restart lar-server.service")
        machine.wait_for_unit("lar-server.service")
        wait_connected()
        assert machine.succeed("cat /var/lib/lar/core/secrets/media-service-id") == service
        assert machine.succeed("cat /var/lib/lar/core/secrets/media-service-key") != key

    with subtest("an upgrade backs up first"):
        machine.succeed("echo 0.0.0-previous > /var/lib/lar/core/version")
        machine.succeed("systemctl restart lar-server.service")
        machine.wait_for_unit("lar-server.service")
        wait_connected()
        machine.succeed("ls /var/lib/lar/core/backups | grep -q '^core-manual-.*\\.zip$'")
        machine.succeed("[ \"$(stat -c %U /var/lib/lar/core/backups/core-manual-*.zip)\" = lar-server ]")

    with subtest("a deployed upgrade clears its backup marker"):
        machine.fail("test -e /var/lib/lar/core/upgrade-backup")
        version = machine.succeed("cat /var/lib/lar/core/version").strip()
        assert "+" in version, version

    with subtest("a retried upgrade does not back up again"):
        machine.succeed(
            "cd /var/lib/lar/core && cp version upgrade-backup && echo 0.0.0-previous > version"
        )
        machine.succeed("systemctl restart lar-server.service")
        machine.wait_for_unit("lar-server.service")
        wait_connected()
        count = machine.succeed("ls /var/lib/lar/core/backups | grep -c '^core-manual-.*\\.zip$'").strip()
        assert count == "1", count

    # Nothing outside Lar's folders may change in the cases below: each path's inode, owner,
    # mode, and link count.
    def listing(*paths):
        return machine.succeed(f"find {' '.join(paths)} -printf '%i %u:%g %m %n %p\\n' | sort")

    def owner(path):
        return machine.succeed(f"stat -c %u:%g {path}").strip()

    def start():
        machine.succeed("systemctl start lar-server.service")
        machine.wait_for_unit("lar-server.service")
        wait_connected()

    state = "/var/lib/lar/server"
    backups = "/var/lib/lar/core/backups"
    transcodes = "/var/cache/lar/transcode"
    service_ids = machine.succeed("echo \"$(id -u lar-server):$(getent group lar-server | cut -d: -f3)\"").strip()

    # 9999 stands in for a user and group that no longer exist, as after an upgrade from 0.11 or
    # earlier: NixOS removes that release's service user, and its folders keep its ids.
    with subtest("folders of another owner refuse the start until the admin runs the chown it names"):
        key = machine.succeed("cat /var/lib/lar/core/secrets/media-service-key")
        machine.succeed("systemctl stop lar-server.service")
        machine.succeed(f"touch {state}/theirs && mkdir -p {transcodes}/downloads")
        machine.succeed(f"mkdir -p {state}/photos/originals && touch {state}/photos/originals/theirs")
        machine.succeed(f"chown -R 9999:9999 {state} {backups} {transcodes}")
        before = listing(state, backups, transcodes)
        log = start_refused()
        assert listing(state, backups, transcodes) == before
        assert f"{state} belongs to uid 9999 and gid 9999, not lar-server:lar-server" in log, log
        assert "refusing to start: /" not in log, log
        assert "first check that no process runs as uid 9999: pgrep -u 9999 must print nothing" in log, log
        commands = printed_fix(log)
        assert commands == [fix_for(transcodes, backups, state)], commands
        machine.succeed(commands[0])
        start()
        machine.succeed(f"test -e {state}/theirs && test -e {state}/photos/originals/theirs")
        machine.succeed(f"ls {backups} | grep -q '^core-manual-.*\\.zip$'")
        owners = machine.succeed(f"find {state} {backups} {transcodes} -printf '%u:%g\\n' | sort -u").split()
        assert owners == ["lar-server:lar-server"], owners
        assert machine.succeed("cat /var/lib/lar/core/secrets/media-service-key") == key

    with subtest("a library file hard-linked into the state folder keeps its owner, through the printed fix too"):
        # A library file of another owner's, hard-linked into a state folder of that owner's: a
        # recursive chown of the folder would re-own it.
        machine.succeed("systemctl stop lar-server.service")
        machine.succeed("install -o 9999 -g 9999 -m 644 /dev/null /srv/media/movies/library-file")
        machine.succeed(f"ln /srv/media/movies/library-file {state}/linked && chown 9999:9999 {state}")
        library = listing("/srv/media")
        commands = printed_fix(start_refused())
        assert commands == [fix_for(state)], commands
        machine.succeed(commands[0])
        assert listing("/srv/media") == library
        log = start_refused()
        assert f"refusing to start: {state}/linked, in {state}, is another user's and has other names" in log, log
        assert listing("/srv/media") == library
        machine.succeed(f"rm {state}/linked /srv/media/movies/library-file")
        start()

    with subtest("a library mounted at or inside a folder of Lar's stops the start, and keeps its owner and mode"):
        # The core's database is inside one of the folders, so its container stops too.
        machine.succeed("systemctl stop lar-server.service podman-lar-core-convex.service")
        machine.succeed("install -o 9999 -g 9999 -m 644 /dev/null /srv/media/movies/library-file")
        library = listing("/srv/media")
        for folder, refusal in [
            (state, f"refusing to start: {state} is a mount point"),
            (transcodes, f"refusing to start: {transcodes} is a mount point"),
            ("/var/lib/lar/core", "refusing to start: /var/lib/lar/core is a mount point"),
        ]:
            machine.succeed(f"mount --bind /srv/media/movies {folder}")
            log = start_refused()
            machine.succeed(f"umount {folder}")
            assert refusal in log, log
            # A fix would cross into the mount, so the check prints none.
            assert printed_fix(log) == [], log
            assert listing("/srv/media") == library
        machine.succeed(f"mkdir {state}/mounted && mount --bind /srv/media/movies {state}/mounted")
        log = start_refused()
        machine.succeed(f"umount {state}/mounted && rmdir {state}/mounted")
        assert f"refusing to start: {state}/mounted is mounted inside {state}" in log, log
        assert listing("/srv/media") == library
        machine.succeed("rm /srv/media/movies/library-file")
        start()

    with subtest("a symlinked dataDir stops everything before it starts, and no tmpfiles rule follows it"):
        # Another install's state behind the symlink, its database folder of another owner and mode.
        machine.succeed("systemctl stop lar-server.service podman-lar-core-convex.service")
        machine.succeed("mkdir -p /srv/other/core/convex /srv/other/server && touch /srv/other/core/convex/theirs")
        machine.succeed("chown -R 9999:9999 /srv/other && chmod 2775 /srv/other/core/convex")
        machine.succeed("mv /var/lib/lar /var/lib/lar.real && ln -s /srv/other /var/lib/lar")
        other = listing("/srv/other")
        machine.succeed("systemd-tmpfiles --create")
        status, _ = machine.execute("systemctl start lar-server.service")
        assert status != 0, "the media service started through the symlink"
        machine.fail("systemctl is-active podman-lar-core-convex.service")
        assert listing("/srv/other") == other
        assert "refusing to start: /var/lib/lar is a symlink to /srv/other" in folders_log()
        machine.succeed("rm /var/lib/lar && mv /var/lib/lar.real /var/lib/lar")
        machine.succeed("systemctl reset-failed")
        start()

    with subtest("a symlinked state folder stops the start"):
        machine.succeed("systemctl stop lar-server.service")
        machine.succeed("mkdir -p /srv/elsewhere && touch /srv/elsewhere/theirs && chown -R 9999:9999 /srv/elsewhere")
        machine.succeed(f"mv {state} {state}.real && ln -s /srv/elsewhere {state}")
        elsewhere = listing("/srv/elsewhere")
        log = start_refused()
        assert f"refusing to start: {state} is a symlink to /srv/elsewhere; set the option to a plain folder" in log, log
        assert listing("/srv/elsewhere") == elsewhere
        machine.succeed(f"rm {state} && mv {state}.real {state}")
        start()

    with subtest("nothing is made below a folder another user can change, even while it swaps the folder"):
        # uid 9999 owns transcodeDir's parent, and swaps transcodeDir between a folder and a symlink
        # to the library as fast as it can, while the service tries to start.
        machine.succeed("systemctl stop lar-server.service")
        machine.succeed(f"rm -rf {transcodes} && chown 9999:9999 /var/cache/lar")
        library = listing("/srv/media")
        machine.succeed(
            "systemd-run --unit=swapper $(command -v setpriv) --reuid=9999 --regid=9999 --clear-groups"
            " $(command -v sh) -c 'export PATH=/run/current-system/sw/bin; cd /var/cache/lar &&"
            " while :; do rm -rf transcode; mkdir transcode; rm -rf transcode; ln -s /srv/media/movies transcode; done'"
        )
        machine.wait_until_succeeds("test -L /var/cache/lar/transcode", timeout=30)
        for _ in range(5):
            start_refused()
        machine.succeed("systemctl is-active swapper && systemctl stop swapper")
        assert listing("/srv/media") == library
        # Made by the admin, it is still refused while that user can swap it.
        machine.succeed(f"rm -rf {transcodes} && install -d -m 700 -o lar-server -g lar-server {transcodes}")
        log = start_refused()
        assert f"refusing to start: /var/cache/lar, on the way to {transcodes}, belongs to uid 9999" in log, log
        machine.succeed(f"rm -rf {transcodes} && chown root:root /var/cache/lar")
        start()
        assert owner(transcodes) == service_ids
  '';
}
