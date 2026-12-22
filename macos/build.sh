#!/bin/sh
# Build the native macOS helpers into ./build next to this script.
set -eu
cd "$(dirname "$0")"
mkdir -p build
swiftc -O -o build/blackhole-capture blackhole-capture.swift
swiftc -O -o build/coreaudio-id coreaudio-id.swift
clang -O2 -Wall -o build/blackhole-rate blackhole-rate.c -framework CoreAudio -framework CoreFoundation
echo "built: $(pwd)/build"
