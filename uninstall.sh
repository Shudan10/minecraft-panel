#!/usr/bin/env bash
#
# Removes everything install.sh created.
#
#   curl -fsSL https://raw.githubusercontent.com/Shudan10/minecraft-panel/main/uninstall.sh | bash
#
# This removes what the installer added: the containers, images, the world's
# data volume, the network and the install directory.
#
# Docker itself is deliberately never touched. It is shared machine-wide, and
# uninstalling it would take every unrelated container, image and volume with
# it. Remove Docker yourself if you want it gone.
#
# Pass --keep-data to preserve the worlds: the data volume, and .env and conf/
# in the install directory, which hold the server's settings.

set -euo pipefail

# The installer copies this script into the install directory, so a copy that
# is sitting in one should remove that one -- not whatever ~/.minecraft-panel
# happens to be. Someone who installed with --dir otherwise runs the copy inside
# their install and watches it leave the directory behind, having removed the
# containers by name from underneath it.
#
# Only trusted when the directory really looks like an install, so a checkout of
# this repository (which has no .env) still falls through to the default.
self_dir() {
    [ -n "${BASH_SOURCE[0]:-}" ] || return 1
    local dir
    dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)" || return 1
    [ -f "$dir/docker-compose.yml" ] && [ -f "$dir/.env" ] || return 1
    printf '%s\n' "$dir"
}

STACK_DIR="${MCP_STACK_DIR:-$(self_dir || echo "$HOME/.minecraft-panel")}"
ASSUME_YES="${MCP_YES:-0}"
KEEP_DATA=0
KEEP_BASE_IMAGES=0

while [ $# -gt 0 ]; do
    case "$1" in
        --dir) STACK_DIR="$2"; shift 2 ;;
        --keep-data) KEEP_DATA=1; shift ;;
        --keep-base-images) KEEP_BASE_IMAGES=1; shift ;;
        --yes|-y) ASSUME_YES=1; shift ;;
        --help|-h)
            cat <<'USAGE'
Usage: uninstall.sh [options]

  --dir <path>          Install directory (default: ~/.minecraft-panel)
  --keep-data           Keep the Minecraft world's data volume, plus .env and conf/ with the server's settings
  --keep-base-images    Keep node / alpine / itzg/minecraft-server and the other pulled base images
  --yes, -y             Do not ask for confirmation
USAGE
            exit 0 ;;
        *) echo "Unknown option: $1 (try --help)" >&2; exit 2 ;;
    esac
done

if [ -t 1 ]; then
    B=$'\033[1m'; DIM=$'\033[2m'; RED=$'\033[31m'; GRN=$'\033[32m'; YLW=$'\033[33m'; CYN=$'\033[36m'; R=$'\033[0m'
else
    B=""; DIM=""; RED=""; GRN=""; YLW=""; CYN=""; R=""
fi
say()  { printf '%s==>%s %s\n' "$CYN" "$R" "$*"; }
ok()   { printf '%s  ok%s %s\n' "$GRN" "$R" "$*"; }
warn() { printf '%swarn%s %s\n' "$YLW" "$R" "$*" >&2; }

# Everything that was there and could not be removed, for the last word.
LEFT=()
left() { LEFT+=("$*"); warn "could not remove $*"; }

# `[ -e /dev/tty ]` is true in containers, cron and CI too, where opening it
# fails; only an actual open says whether there is anyone to ask.
have_tty() { ( : </dev/tty ) 2>/dev/null; }

confirm() {
    [ "$ASSUME_YES" = "1" ] && return 0
    if ! have_tty; then
        warn "No terminal to ask on. Re-run with --yes to remove without asking."
        return 1
    fi
    printf '%s [y/N] ' "$1" > /dev/tty
    local reply; read -r reply < /dev/tty || reply=""
    case "$reply" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

SUDO=""
if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi

DOCKER_SUDO=""
if command -v docker >/dev/null 2>&1; then
    docker info >/dev/null 2>&1 || DOCKER_SUDO="$SUDO"
fi
d() { $DOCKER_SUDO docker "$@"; }

# One value from the install's .env, or the default the compose file falls
# back to. Read up front, while the file is still there.
env_get() {
    local v=""
    [ -f "$STACK_DIR/.env" ] && v="$(sed -n "s/^$1=//p" "$STACK_DIR/.env" 2>/dev/null | tail -n 1)"
    # Quoted the way install.sh and the panel quote anything beyond plain
    # characters; the values read here never need more than the quotes off.
    case "$v" in
        \'*\') v="${v#\'}"; v="${v%\'}" ;;
        \"*\") v="${v#\"}"; v="${v%\"}" ;;
    esac
    printf '%s\n' "${v:-$2}"
}

# An image tag from .env, refused unless it is plainly a tag, so a stray
# character cannot turn `docker rmi` into something else.
tag_from_env() {
    local v; v="$(env_get "$1" "$2")"
    case "$v" in *[!A-Za-z0-9._-]*) v="$2" ;; esac
    printf '%s\n' "$v"
}

printf '\n%sRemove Minecraft Panel%s\n' "$B" "$R"
printf '%s  directory %s%s\n' "$DIM" "$STACK_DIR" "$R"
if [ "$KEEP_DATA" = "1" ]; then
    printf '%s  the world will be KEPT: its volume, and .env and conf/ with the settings%s\n\n' "$DIM" "$R"
else
    printf '%s  the world will be DELETED, along with everything built in it%s\n\n' "$YLW" "$R"
fi

confirm "Proceed?" || { echo "Nothing was removed."; exit 0; }

# Everything below that depends on the install's own settings reads them now,
# before any of it is removed.
MINECRAFT_TAG="$(tag_from_env MINECRAFT_IMAGE_VERSION latest)"

# ------------------------------------------------------------- containers ----

if command -v docker >/dev/null 2>&1 && d info >/dev/null 2>&1; then
    if [ -f "$STACK_DIR/docker-compose.yml" ]; then
        say "Stopping the stack"
        compose_files=(-f "$STACK_DIR/docker-compose.yml")
        [ -f "$STACK_DIR/conf/apps-ports.yml" ] && compose_files+=(-f "$STACK_DIR/conf/apps-ports.yml")
        # Every profile is named, or the services behind them are invisible to
        # compose and their containers and volumes are left behind as orphans.
        down=(--profile minecraft down --remove-orphans --rmi local)
        [ "$KEEP_DATA" = "1" ] || down+=(--volumes)
        d compose "${compose_files[@]}" --project-directory "$STACK_DIR" "${down[@]}" 2>/dev/null \
            || warn "compose down reported an error; removing objects individually."
    fi

    say "Removing leftover containers"
    # Every container the stack runs, by name, for when compose could not
    # (no compose file, or one from a different version). The last three are
    # the panel's own short-lived helpers, which remove themselves and are only
    # here for one that died part-way and still holds its name.
    #
    # -v takes the container's anonymous volumes with it -- never a named
    # one, so this is safe with --keep-data.
    for name in minecraft-panel-manager minecraft-panel-minecraft \
               minecraft-panel-update minecraft-panel-restart minecraft-panel-teardown; do
        d container inspect "$name" >/dev/null 2>&1 || continue
        if d rm -fv "$name" >/dev/null 2>&1; then ok "removed container $name"; else left "container $name"; fi
    done

    say "Removing images"
    # Images this stack built.
    while read -r image; do
        [ -n "$image" ] || continue
        if d rmi -f "$image" >/dev/null 2>&1; then ok "removed image $image"; else left "image $image"; fi
    done < <(d images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | grep '^minecraft-panel/' || true)

    if [ "$KEEP_BASE_IMAGES" = "0" ]; then
        # Base images the stack pulled, at the tags this install uses. The
        # server's comes from .env, so it is read from it rather than assumed:
        # `docker rmi itzg/minecraft-server` means :latest and never matches a
        # pinned one. These may be shared with other projects, so a refusal
        # here is expected and harmless, and not counted as something left
        # behind. node, alpine and the docker CLI are left alone: other stacks
        # on this machine build on them. Keep in step with baseImages() in
        # manager/lib/selfservice.js.
        for image in "itzg/minecraft-server:$MINECRAFT_TAG"; do
            d image inspect "$image" >/dev/null 2>&1 || continue
            if d rmi "$image" >/dev/null 2>&1; then
                ok "removed image $image"
            else
                printf '%s  kept%s %s, something else uses it\n' "$DIM" "$R" "$image"
            fi
        done
    fi

    if [ "$KEEP_DATA" = "0" ]; then
        say "Removing volumes"
        # Every named volume in docker-compose.yml, plus whatever compose
        # labelled as this project's -- so one added later is not missed here.
        # Keep in step with VOLUMES in manager/lib/selfservice.js.
        volumes=" minecraft-panel-minecraft-data "
        while read -r v; do
            [ -n "$v" ] || continue
            case "$volumes" in *" $v "*) ;; *) volumes="$volumes$v " ;; esac
        done < <(d volume ls -q --filter label=com.docker.compose.project=minecraft-panel 2>/dev/null || true)
        for volume in $volumes; do
            d volume inspect "$volume" >/dev/null 2>&1 || continue
            if d volume rm -f "$volume" >/dev/null 2>&1; then ok "removed volume $volume"; else left "volume $volume"; fi
        done
    fi

    say "Removing the network"
    for net in minecraft-panel-net; do
        d network inspect "$net" >/dev/null 2>&1 || continue
        if d network rm "$net" >/dev/null 2>&1; then ok "removed network $net"; else left "network $net (a container outside this stack is still on it)"; fi
    done

    # Our images are gone by this point, so their build cache is now dangling
    # and this reclaims it. Plain
    # `prune` without -a leaves cache that other projects' images still
    # reference, which is the point -- nothing unrelated gets touched.
    d builder prune -f >/dev/null 2>&1 || true
elif command -v docker >/dev/null 2>&1; then
    warn "Docker is installed but not answering, so nothing in it could be removed."
    LEFT+=("every container, image, volume and network of this stack (Docker was not answering; start it and run this again)")
else
    warn "Docker is not installed, so there are no containers, images or volumes to remove."
fi

# -------------------------------------------------------------- directory ----

# rm -rf, then the same with sudo if that is what it takes. An Update from the
# panel before this version left manager/ and the rest owned by
# root, and a plain rm -rf could not get into them -- which under set -e ended
# the uninstall right here, after the volumes were already gone, with the
# directory half-deleted and no word about what was left.
remove_path() {
    rm -rf "$1" 2>/dev/null || true
    if [ -e "$1" ] && [ -n "$SUDO" ]; then
        warn "Some of $1 belongs to root (an earlier Update from the panel wrote it), so removing it with sudo"
        $SUDO rm -rf "$1" 2>/dev/null || true
    fi
    [ -e "$1" ] && left "$1 (run: sudo rm -rf \"$1\")"
    return 0
}

# Piece by piece, and the two files that mark this as an install last. If
# anything cannot be removed, those stay -- so that running this again, once
# sudo works, still recognises the directory and finishes the job, rather than
# refusing a half-emptied folder as "not an install".
# What the installer puts there (CODE_ITEMS in install.sh), and what the panel
# writes there itself. Only these are removed: anything else in the folder was
# put there by somebody else, and is listed and left alone.
INSTALL_ITEMS="manager uninstall.sh dev.sh README.md"
DATA_ITEMS="conf logs"

remove_install_dir() {
    local before="${#LEFT[@]}" item entry
    for item in $INSTALL_ITEMS; do
        [ -e "$STACK_DIR/$item" ] || [ -L "$STACK_DIR/$item" ] || continue
        remove_path "${STACK_DIR:?}/$item"
    done
    if [ "$KEEP_DATA" != "1" ]; then
        for item in $DATA_ITEMS; do
            [ -e "$STACK_DIR/$item" ] && remove_path "${STACK_DIR:?}/$item"
        done
    fi
    if [ "${#LEFT[@]}" -gt "$before" ]; then
        warn "Left .env and docker-compose.yml in $STACK_DIR, so running this again still finds the install."
        return 0
    fi
    remove_path "${STACK_DIR:?}/docker-compose.yml"
    if [ "$KEEP_DATA" = "1" ]; then
        ok "kept $STACK_DIR/.env and $STACK_DIR/conf"
        return 0
    fi
    remove_path "${STACK_DIR:?}/.env"
    local others=()
    shopt -s nullglob dotglob
    for entry in "$STACK_DIR"/*; do others+=("${entry##*/}"); done
    shopt -u nullglob dotglob
    if [ "${#others[@]}" -eq 0 ]; then
        rmdir "$STACK_DIR" 2>/dev/null && ok "removed $STACK_DIR"
    else
        warn "Left in $STACK_DIR, as the installer did not put them there: ${others[*]}"
    fi
}

# An install, not just any folder with a compose file in it: its compose
# project is minecraft-panel, or (after --keep-data) its .env is ours.
looks_like_install() {
    grep -qs '^name:[[:space:]]*minecraft-panel[[:space:]]*$' "$STACK_DIR/docker-compose.yml" && return 0
    [ ! -e "$STACK_DIR/docker-compose.yml" ] && grep -qs '^\(STACK_DIR\|GUI_PORT\)=' "$STACK_DIR/.env" && return 0
    return 1
}

if [ -d "$STACK_DIR" ]; then
    # Refuse to delete anything that is not recognisably our install directory.
    if looks_like_install; then
        if [ "$KEEP_DATA" = "1" ]; then
            say "Removing the install directory's code, keeping .env and conf/"
        else
            say "Removing $STACK_DIR"
        fi
        remove_install_dir
    else
        warn "$STACK_DIR does not look like a Minecraft Panel install, so leaving it alone."
    fi
fi

# ------------------------------------------------------------------ done ----

if [ "${#LEFT[@]}" -eq 0 ]; then
    if [ "$KEEP_DATA" = "1" ]; then
        printf '\n%sDone.%s Every container, image and network this stack created is gone.\n' "$GRN$B" "$R"
        printf 'The world'"'"'s volume is kept, and so are %s/.env and conf/, which hold the\n' "$STACK_DIR"
        printf 'server'"'"'s settings. Installing again with --dir "%s" picks them back up.\n' "$STACK_DIR"
    else
        printf '\n%sDone.%s Every container, image, volume and file this stack created is gone.\n' "$GRN$B" "$R"
    fi
else
    printf '\n%sFinished, but some of it is still here:%s\n' "$YLW$B" "$R"
    for item in "${LEFT[@]}"; do printf '  - %s\n' "$item"; done
    printf '%sRunning this again removes whatever it can reach.%s\n' "$DIM" "$R"
fi
printf '%sDocker itself was left installed.%s\n\n' "$DIM" "$R"
[ "${#LEFT[@]}" -eq 0 ]
