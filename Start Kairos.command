#!/bin/bash
set -u
cd "$(dirname "$0")" || exit 1
if ! ./start.sh "$@"; then
  echo ""
  read -r -p "Press Enter to close this window..." _
  exit 1
fi
echo ""
read -r -p "Kairos is running. Press Enter to close this window..." _
