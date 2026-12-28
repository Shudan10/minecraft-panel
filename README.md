# Minecraft Panel

A Minecraft server at home in one command: a web control panel that installs,
runs and backs up one world that Java and Bedrock players share.

```bash
curl -fsSL https://raw.githubusercontent.com/Shudan10/minecraft-panel/main/install.sh | bash
```

It installs Docker if it is missing, sets up the control panel, prints a
password, and stops. The server itself is installed from the panel when you ask
for it.

---

## What you get

**The panel** — a page for each part of the server, a switch to start and stop
it, and a page for the machine itself: how much disk and memory are left, how
busy the processor is, and which of the stack's containers are running. It
holds the Docker socket, so it is password-protected and that is not optional.

**Minecraft** — one world that Java Edition and Bedrock Edition (phones,
tablets, Windows, consoles) join together. It is a Paper server with Geyser and
Floodgate, so Bedrock players sign in with their Xbox account and need no Java
one. The panel holds the settings worth having (game mode, difficulty, PvP,
memory, version, world seed) and manages who can play: an allow list,
operators, bans and kicks, by Java name or Bedrock gamertag, whether or not the
server is running. The Players page shows who is online and, under Tried to
join, anyone turned away for not being on the list, with a button to add them. Add your own Java Edition worlds by uploading them or from a
folder on this machine, and switch between them under Worlds; the one you leave
is kept. The Log page shows what the server says and takes commands. On a phone, or added
to its home screen, a dock along the bottom takes the sidebar's place: Players,
Worlds, Server, Settings and More (Log, Updates, Backups, This machine and
Panel settings), with the start/stop switch on the Server page. Paper and
Geyser are fetched fresh on every start, so a restart is also the update.

Xbox, PlayStation and Switch have no Add Server button, so one switch under
Settings adds [MCXboxBroadcast](https://github.com/MCXboxBroadcast/Broadcaster):
the server signs in to a Microsoft account of its own (use a spare one, with an
Xbox profile made at xbox.com first), and anyone who adds that account as a
friend sees the server under Minecraft's Friends tab and joins from there.
Joins are relayed through Xbox Live, so this needs no port forwarding. The
panel shows the sign-in code and, once it has worked, the gamertag to give
console players.

**Join addresses** — the Server page lists what to type into each game: this
machine's address on your home network, its Tailscale name when the machine is
on a tailnet (friends on your tailnet then join with no port forwarding), and,
on request, your public address for players elsewhere.

**Your own address** — with a domain on Cloudflare, the Server page can give
the server a name like `mc.yourdomain.com`. Paste an API token (the *Edit zone
DNS* template plus *Zone → Zone → Read*), pick the name, and the panel makes a
DNS-only record pointing at your home's public address, checking every five
minutes and moving it when the address changes. It is DNS, not a Cloudflare
tunnel, because a free tunnel only carries web traffic: the router still needs
the ports forwarded. The panel only ever changes or removes the record it made,
and it will not point the name at a Mullvad address when the machine is on the
VPN.

**Backups** — the world and the panel's own settings, on a drive plugged into
the machine, two ways: **Back up now**, to the drive you pick, whenever you
press it; and **Every night at 3 AM** (the machine's timezone), to the drive
picked for it, once switched on. Each is a dated archive in
`Minecraft Panel backups/` on the drive, and the last few of each are kept
(three unless changed); older ones are removed from that folder only, and
lowering the number lists what it would remove and asks first. The world is
saved and paused while it is copied, so players can keep playing. Each backup
and restore keeps its whole log in `logs/backups/` in the install directory.
The Restore tab lists what is on the drive you pick and puts any copy back:
it saves things as they are first, so a restore can be undone the same way,
then stops the server, replaces its data and starts it again. The
panel-settings copy holds the panel's password hash, so anyone with the drive
can read it.

## Installing

```bash
curl -fsSL https://raw.githubusercontent.com/Shudan10/minecraft-panel/main/install.sh | bash
```

Or from a checkout, which uses the files next to the script rather than
downloading them:

```bash
git clone https://github.com/Shudan10/minecraft-panel.git && cd minecraft-panel && ./install.sh
```

Then open `http://localhost:8425`, or the same port on this machine's address
from any other device on your network.

### Options

`install.sh`:

| Flag | Environment variable | Default | What it does |
|---|---|---|---|
| `--dir <path>` | `QSH_STACK_DIR` | `~/.minecraft-panel` | Where everything lives |
| `--gui-port <port>` | `QSH_GUI_PORT` | `8425` | The panel's port |
| `--bind <address>` | `QSH_MANAGER_BIND` | `0.0.0.0` | What the panel listens on |
| `--password <pass>` | `QSH_ADMIN_PASSWORD` | generated | The panel password |
| `--stack-repo <owner/repo>` | `QSH_STACK_REPO` | `Shudan10/minecraft-panel` | The GitHub repository to fetch the stack from (ignored when run from a checkout) |
| `--stack-ref <ref>` | `QSH_STACK_REF` | `main` | The branch or tag of that repository |
| `--yes, -y` | `QSH_YES=1` | | Do not ask anything: install Docker if it is missing, and generate a password if none is given |
| `--skip-docker-install` | `QSH_SKIP_DOCKER_INSTALL=1` | | Stop with an error instead of installing Docker |

`QSH_DOCKER_PROBE_TIMEOUT` (default `10`, seconds) is how long one check of
the Docker daemon may take before it counts as not answering.

With no terminal to ask on — a CI job, `ssh host 'bash -s'`, a container
without `-t` — the installer cannot ask for a password or for permission to
install Docker, so it stops before doing anything and says so. Give it
`--password` (and `--yes` if Docker may need installing), or `--yes` alone to
have a password generated and printed.

Re-running the installer is safe: it replaces the code, keeps `conf/`, and in
`.env` changes only its own settings (the directory, repository, port and
bind address, the session secret and the password hash), keeping everything
the panel wrote there.

`uninstall.sh`:

| Flag | Environment variable | What it does |
|---|---|---|
| `--dir <path>` | `QSH_STACK_DIR` | The install to remove (default: the directory the script is in, if that is an install, else `~/.minecraft-panel`) |
| `--keep-data` | | Keep the world's data volume, and `.env` and `conf/` with the server's settings |
| `--keep-base-images` | | Keep the pulled base images (node, alpine, itzg/minecraft-server), which other projects may share |
| `--yes, -y` | `QSH_YES=1` | Do not ask for confirmation |

### About the password

The panel drives the Docker daemon, which is root on the machine. It also binds
every interface by default, because a game server is a thing you want to open
from your phone. Those two facts together mean a password is required, so the
installer generates one and prints it if you do not supply one. Only a scrambled
copy is stored — it cannot be read back out of the files, so write it down. You
can change it any time under Panel settings.

If you would rather it were reachable only from the machine itself, install with
`--bind 127.0.0.1`; the panel will then let you remove the password entirely.

## First run

Only the panel is installed. Open it and press **Install Minecraft**: it
downloads the server image and creates the container, then leaves it
**stopped**. Accept Mojang's EULA under Settings; the server will not start
without it. The switch in the sidebar is what starts and stops it, and stopping
keeps everything — the container, the world and the image. Throwing it away is
under Panel settings → Uninstall Minecraft, and it says what it will delete.

People on your network join with the address on the Server page. To let friends
elsewhere in, forward TCP 25565 and UDP 19132 on your router to this machine,
and turn on **Only players on this list can join** under Players before you do.

Then, under **Backups**, pick a drive and switch on **Every night at 3 AM**.

## Staying up to date

The panel checks once an hour whether it, or the server's image, has a newer
version, and shows a banner along the top when one does. Nothing updates by
itself: See update goes to the Updates page, and Later hides the banner in that
browser until a newer version comes along. Checking asks GitHub and Docker Hub
and sends them nothing about your server beyond the request itself.

The Updates page has both: the panel's own update, which downloads this
repository, rebuilds the panel and restarts it while the server keeps running,
and the `itzg/minecraft-server` image (and a Restart, which fetches the newest
Paper and Geyser). While the panel updates, the whole window shows its
progress: a bar, the four steps and the updater's output as it goes (kept in
`conf/last-update.log`), and it reloads onto the new version by itself.

## Where things live

Everything is in one directory (`~/.minecraft-panel` by default):

```
docker-compose.yml     the stack
manager/               the control panel (Node, no dependencies)
conf/                  generated state: settings, the port override,
                       build records
logs/backups/          the log of every backup and restore
.env                   the server's settings and the panel password hash
```

The world lives in a Docker volume (`minecraft-panel-minecraft-data`), not in
that directory, so removing the directory does not remove it. `uninstall.sh`
removes both.

## Removing it

```bash
bash ~/.minecraft-panel/uninstall.sh
```

It removes the containers, images, volume and network, and the install
directory. If something cannot be removed, it says what, and running it again
picks up where it stopped. Files an older in-panel Update left owned by root
are removed with `sudo`.

`--keep-data` keeps the volume and, in the install directory, `.env` and
`conf/`. Installing again with the same `--dir` picks all of it back up.

Docker itself is never touched: it is shared machine-wide, and removing it
would take every unrelated container with it.

The panel has the same thing under Panel settings → Remove everything. It
leaves one thing of its own behind, the small `docker:29.9.3-cli` image it runs
in, since Docker will not delete an image while it is running; it says so, and
`docker rmi docker:29.9.3-cli` takes it away afterwards.

## Developing

`dev.sh` mounts your checkout over the files baked into the running image, so
edits show up without a rebuild:

```bash
./dev.sh link      # serve straight from this repo
./dev.sh watch     # same, and restart the panel on every change
./dev.sh unlink    # back to the image
./dev.sh sync      # copy the repo in and rebuild for real
./dev.sh status    # which copy is actually live
```

The panel reloads the open browser tab by itself when the server restarts, so
`watch` is generally the one you want.

The panel's look is `manager/public/style.css`, with
`manager/public/theme.css` loaded after it for the Minecraft theme.

There is a pre-commit hook that refuses commits carrying secrets or generated
state. Enable it once per clone:

```bash
git config core.hooksPath .githooks
```

## Credit

Stripped down from the author's home server panel
([Shudan10/Home](https://github.com/Shudan10/Home)), which began as
[Kaspa Quick Start](https://github.com/KaspaSilver/Quick-Start-Kaspa).

## Licence

GPL-3.0. See [LICENSE](LICENSE).
