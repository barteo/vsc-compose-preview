#!/bin/sh
# Builds dist/daemon.jar, the renderer process, against the pinned compose-preview-renderer jar.
# The jar is taken from Gradle's cache when it's there, else downloaded from Google's Maven
# repository and checked against its SHA-1.
set -eu
cd "$(dirname "$0")/.."
RENDERER_VERSION=0.0.1-alpha16
NAME=compose-preview-renderer-$RENDERER_VERSION.jar
JAR=$(ls "${GRADLE_USER_HOME:-$HOME/.gradle}"/caches/modules-2/files-2.1/com.android.tools.compose/compose-preview-renderer/$RENDERER_VERSION/*/$NAME 2>/dev/null | head -1 || true)
if [ -z "$JAR" ]; then
  mkdir -p build/deps
  JAR=build/deps/$NAME
  if [ ! -f "$JAR" ]; then
    URL=https://dl.google.com/android/maven2/com/android/tools/compose/compose-preview-renderer/$RENDERER_VERSION/$NAME
    curl -fsSL -o "$JAR.tmp" "$URL"
    EXPECTED=$(curl -fsSL "$URL.sha1")
    ACTUAL=$(shasum -a 1 "$JAR.tmp" | cut -d' ' -f1)
    [ "$EXPECTED" = "$ACTUAL" ] || { echo "SHA-1 mismatch for $NAME" >&2; rm -f "$JAR.tmp"; exit 1; }
    mv "$JAR.tmp" "$JAR"
  fi
fi
rm -rf build/daemon-classes && mkdir -p build/daemon-classes dist
javac --release 17 -Xlint:all -Xlint:-options -cp "$JAR" -d build/daemon-classes daemon/src/ComposePreviewDaemon.java daemon/src/Unzip.java
jar cf dist/daemon.jar -C build/daemon-classes .
echo "dist/daemon.jar"
