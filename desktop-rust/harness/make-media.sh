#!/bin/sh
# Makes the files harness/media.js needs, in a new folder: harness/make-media.sh <folder>. Needs ffmpeg.
set -e
mkdir "$1"; cd "$1"
ffmpeg -v error -f lavfi -i testsrc=size=1600x1200 -frames:v 1 photo.png
sips -s format heic photo.png --out photo.heic >/dev/null
sips -s format tiff photo.png --out scan.tiff >/dev/null
sips -s format pdf photo.png --out page.pdf >/dev/null
ffmpeg -v error -f lavfi -i sine=duration=2 tone.mp3
# The index of this file is at its end, which only works with random access
ffmpeg -v error -f lavfi -i testsrc2=size=1920x1080:rate=30 -t 10 -c:v h264_videotoolbox -b:v 40M clip.mp4
ffmpeg -v error -f lavfi -i testsrc2=size=640x360:rate=30 -t 2 -c:v libvpx clip.webm
echo first > note.txt
mkdir "album ü"; cp tone.mp3 "album ü/it's 1.mp3"
