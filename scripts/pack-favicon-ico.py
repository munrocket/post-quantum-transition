#!/usr/bin/env python3
import struct
import sys
from pathlib import Path


def pack_ico(entries: list[tuple[int, int, bytes]]) -> bytes:
    n = len(entries)
    offset = 6 + 16 * n
    out = struct.pack("<HHH", 0, 1, n)
    blobs = b""
    for w, h, data in entries:
        out += struct.pack(
            "<BBBBHHII",
            w if w < 256 else 0,
            h if h < 256 else 0,
            0,
            0,
            1,
            32,
            len(data),
            offset + len(blobs),
        )
        blobs += data
    return out + blobs


def main() -> None:
    if len(sys.argv) < 3:
        raise SystemExit("usage: pack-favicon-ico.py <out.ico> <png> [png...]")
    out = Path(sys.argv[1])
    entries: list[tuple[int, int, bytes]] = []
    for p in map(Path, sys.argv[2:]):
        data = p.read_bytes()
        # read IHDR size
        w = int.from_bytes(data[16:20], "big")
        h = int.from_bytes(data[20:24], "big")
        entries.append((w, h, data))
    out.write_bytes(pack_ico(entries))
    print(f"wrote {out} ({out.stat().st_size} bytes, {len(entries)} sizes)")


if __name__ == "__main__":
    main()
