#!/usr/bin/env python3
"""Check the page's archive against the mach-o-vita tools, with a real IPA.

  python3 tests/compare_with_port.py GAME.ipa PATH/TO/mach-o-vita [--psarc FILE]

1. Prepares the IPA with the port's tools/prepare_nba2k16.py.
2. Cuts the 64-bit package off Assets.car, drops the files the port never
   reads, and packs the rest with the port's tools/pack_psarc.py.
3. Requires the page's archive to be the same, byte for byte.
4. Reads the page's archive with the loader's own C reader (source/reimpl/psarc.c).

--psarc checks an archive saved from the page; without it, tests/build.js makes
one. Needs about 9 GB of free disk space, node, cc and zlib. The mach-o-vita
checkout must be one that has games/nba2k16.
"""
import argparse
import filecmp
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile
import zlib
from pathlib import Path

HERE = Path(__file__).resolve().parent
APP = "NBA 2K16.app"
KEPT = {"Assets.car", "Info.plist", "NBA 2K16"}
SIGNATURE = b"DataAssetDevice V1.0.13 PP&CC Visual Concepts Signed\0"

READER = r'''
#include "reimpl/psarc.h"
#include <assert.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <zlib.h>
void ml_log_write(const char *level, const char *fmt, ...) { (void)level; (void)fmt; }
int ml_psarc_platform_open(const char *path) { return open(path, O_RDONLY); }
void ml_psarc_platform_close(int handle) { close(handle); }
ssize_t ml_psarc_platform_pread(int h, void *b, size_t n, uint64_t at) { return pread(h, b, n, (off_t)at); }
int64_t ml_psarc_platform_size(int h) { struct stat s; return fstat(h, &s) ? -1 : (int64_t)s.st_size; }
uint32_t ml_psarc_platform_mtime(const char *path) { (void)path; return 0; }
void ml_psarc_platform_wait(void) {}
int64_t ml_psarc_platform_file_size(const char *path) { (void)path; return -1; }
int ml_psarc_platform_create(const char *path) { (void)path; return -1; }
int ml_psarc_platform_write(int h, const void *b, size_t n) { (void)h; (void)b; (void)n; return -1; }
int main(int argc, char **argv) {
    static unsigned char buffer[1 << 20];
    assert(ml_psarc_active());
    for (int i = 1; i < argc; i++) {
        char path[2048]; snprintf(path, sizeof(path), "%s%s", IOS_BUNDLE_PATH, argv[i]);
        int entry = ml_psarc_open(path); assert(entry >= 0);
        struct stat info; assert(ml_psarc_stat(path, &info) == 1);
        /* The console's off_t is 32-bit. */
        assert((uint64_t)info.st_size == ml_psarc_size(entry) && info.st_size <= 0x7fffffff);
        uLong crc = 0; uint64_t at = 0; ssize_t got;
        while ((got = ml_psarc_pread(entry, buffer, sizeof(buffer), at)) > 0) {
            crc = crc32(crc, buffer, (uInt)got); at += (uint64_t)got;
        }
        assert(!got && at == ml_psarc_size(entry));
        printf("%08lx %llu %s\n", crc, (unsigned long long)at, argv[i]);
    }
    return 0;
}
'''


def file_crc(path):
    crc = 0
    with path.open("rb") as stream:
        while chunk := stream.read(1 << 22):
            crc = zlib.crc32(chunk, crc)
    return crc


def prepare(ipa, port, work):
    with zipfile.ZipFile(ipa) as archive:
        archive.extractall(work / "ipa")
    sys.path.insert(0, str(port / "tools"))
    import ios_macho
    if not hasattr(ios_macho, "prepare_app_bundle"):
        # The function was renamed there; prepare_nba2k16.py still uses the old name.
        ios_macho.prepare_app_bundle = ios_macho.prepare_app_directory
    import prepare_nba2k16
    prepare_nba2k16.prepare(work / "ipa", work / "data")
    shutil.rmtree(work / "ipa")
    return work / "data" / APP


def trim(app):
    """Keep Assets.car up to the end of its 32-bit package."""
    with (app / "Assets.car").open("r+b") as assets:
        head = assets.read(1 << 20)
        base = head.index(SIGNATURE)
        payload, width, index = struct.unpack_from("<QII", head, base + 64)
        assert width == 32, "the first package is not the 32-bit one"
        assets.truncate(base + 88 + index + payload)
    for path in app.iterdir():
        if path.name not in KEPT:
            shutil.rmtree(path) if path.is_dir() else path.unlink()
    assert {path.name for path in app.iterdir()} == KEPT


def read_with_loader(psarc, app, port, work):
    """The loader looks for <data>/nba2k16.psarc, or for "NBA 2K16.app.psarc" before that was added."""
    data = work / "console" / "nba2k16"
    data.mkdir(parents=True)
    source = port / "source/reimpl/psarc.c"
    named = "DATA_PATH \"<game>.psarc\"" in source.read_text()
    os.symlink(psarc.resolve(), data / ("nba2k16.psarc" if named else APP + ".psarc"))
    (work / "reader.c").write_text(READER)
    subprocess.run(["cc", "-std=gnu11", "-O2", "-fsanitize=address,undefined", "-fno-sanitize-recover=all",
                    f"-I{port / 'source'}", f'-DIOS_BUNDLE_PATH="{data}/{APP}/"', f'-DDATA_PATH="{data}/"',
                    str(work / "reader.c"), str(source), "-lz", "-o", str(work / "reader")], check=True)
    names = sorted(KEPT)
    got = subprocess.run([str(work / "reader"), *names], check=True, capture_output=True, text=True).stdout
    want = "".join(f"{file_crc(app / n):08x} {(app / n).stat().st_size} {n}\n" for n in names)
    assert got == want, f"the loader reads\n{got}instead of\n{want}"
    print(f"loader reads every file correctly ({'nba2k16.psarc' if named else 'only as ' + APP + '.psarc'})")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("ipa", type=Path)
    parser.add_argument("port", type=Path)
    parser.add_argument("--psarc", type=Path)
    args = parser.parse_args()
    port = args.port.resolve()
    with tempfile.TemporaryDirectory(prefix="nba2k16-") as tmp:
        work = Path(tmp)
        app = prepare(args.ipa, port, work)
        trim(app)
        reference = work / "reference.psarc"
        subprocess.run([sys.executable, str(port / "tools/pack_psarc.py"), "pack", str(app), "-o", str(reference)], check=True)
        psarc = args.psarc
        if not psarc:
            psarc = work / "nba2k16.psarc"
            subprocess.run(["node", str(HERE / "build.js"), str(args.ipa), str(psarc)], check=True)
        assert filecmp.cmp(psarc, reference, shallow=False), "the archive differs from the port's tools"
        print(f"identical to the port's tools: {psarc.stat().st_size} bytes")
        read_with_loader(psarc, app, port, work)


if __name__ == "__main__":
    main()
