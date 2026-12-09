import base64
import json
import shutil
import sys
from pathlib import Path

from mutagen import File
from mutagen.flac import Picture

source, staged, mode, cover, fields = sys.argv[1:]
if mode == "edit":
    shutil.copyfile(source, staged)

track = File(staged)
for key, value in json.loads(fields).items():
    if value is not None:
        track[key] = value

picture_keys = ("metadata_block_picture", "coverart", "coverartmime")
if cover:
    picture = Picture()
    picture.type = 3
    picture.mime = "image/jpeg"
    picture.data = Path(cover).read_bytes()
    for key in picture_keys:
        track.pop(key, None)
    track["metadata_block_picture"] = base64.b64encode(picture.write()).decode("ascii")
elif mode == "cut":
    original = File(source)
    for key in picture_keys:
        if key in original:
            track[key] = original[key]

track.save()
