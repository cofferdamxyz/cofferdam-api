#!/usr/bin/env bash
# Copyright (c) 2026 Cofferdam Inc.
# SPDX-License-Identifier: Apache-2.0
#
# Puts the voice previews `make-previews.mjs` wrote into the R2 bucket `cofferdam-voice-previews`, under the version
# `src/routes/voicePreviews.ts` `PREVIEWS_VERSION` names (workspace decision 0137). Run from cofferdam-api on the Mac:
#
#   direnv exec .. bash scripts/voice/upload-previews.sh <dir> [version]
set -euo pipefail
DIR="${1:?usage: upload-previews.sh <dir> [version]}"
VERSION="${2:-v1}"
count=0
for f in "$DIR"/*.m4a; do
  name="$(basename "$f")"
  yarn -s wrangler r2 object put "cofferdam-voice-previews/$VERSION/$name" --file "$f" --content-type audio/mp4 --remote >/dev/null
  count=$((count + 1))
done
echo "uploaded $count previews to cofferdam-voice-previews/$VERSION/"
