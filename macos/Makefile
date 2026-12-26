# Build the native macOS helpers for the syncroom stack.
# Requires the Xcode Command Line Tools (swiftc and clang).
#
#   make            build all three helpers into ./build
#   make install    build and copy the helpers and blackhole-to-pipe.py into
#                   $(PREFIX)/bin (default ~/audio/owntone/bin)
#   make clean
#
# Note: macOS ties the Microphone privacy grant for blackhole-capture to the
# binary's code signature. Rebuilding it can reset that grant, so only rebuild
# it when the source changes, and re-check the permission afterwards.

PREFIX ?= $(HOME)/audio/owntone
BUILD  := build
SWIFTC ?= swiftc
CC     ?= clang

HELPERS := $(BUILD)/blackhole-capture $(BUILD)/coreaudio-id $(BUILD)/blackhole-rate

.PHONY: all install clean

all: $(HELPERS)

$(BUILD):
	mkdir -p $(BUILD)

$(BUILD)/blackhole-capture: blackhole-capture.swift | $(BUILD)
	$(SWIFTC) -O -o $@ $<

$(BUILD)/coreaudio-id: coreaudio-id.swift | $(BUILD)
	$(SWIFTC) -O -o $@ $<

$(BUILD)/blackhole-rate: blackhole-rate.c | $(BUILD)
	$(CC) -O2 -Wall -o $@ $< -framework CoreAudio -framework CoreFoundation

install: all
	mkdir -p $(PREFIX)/bin
	install -m 755 $(HELPERS) $(PREFIX)/bin/
	install -m 755 blackhole-to-pipe.py $(PREFIX)/bin/
	install -m 755 karaoke_worker.py $(PREFIX)/bin/
	install -m 644 karaoke_dsp.py $(PREFIX)/bin/
	install -m 644 karaoke_pipe_io.py $(PREFIX)/bin/

clean:
	rm -rf $(BUILD)
