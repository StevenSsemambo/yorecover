"""What is inside the test images in testdata/ (shared by make_fixtures.py and the tests).

File contents are generated from the file name, so the images only need to be
stored once and the expected bytes can be recomputed anywhere."""
import random


def content(name, size):
    return random.Random(name).getrandbits(8 * size).to_bytes(size, "little")


# Live files present in every fixture image: path -> size in bytes.
LIVE = {
    "README.TXT": 700,
    "Docs/Long Document Name here.docx": 9000,
    "Docs/Sub/Ssemambo Okuyiga.pdf": 6000,
    "Holiday Photos/IMG_0001.JPG": 20000,
    "Frag/Big file.bin": 30000,       # stored in several pieces (fragmented)
    "Frag/Second.bin": 12000,
}

# Files that were deleted before the image was saved.
DELETED = {
    "To be deleted.xlsx": 4000,
    "Docs/gone.txt": 2000,
}

# Only the exFAT image (FAT long names cannot be created portably with mtools).
EXFAT_ONLY = {
    "Okuyiga Ennyimba/Ekitabo ky’Abayizi ŋ ñ.txt": 1500,
}



def fragmented(fs):
    """Files whose clusters are NOT consecutive on disk in the given image."""
    return {"Frag/Big file.bin", "Frag/Second.bin"} if fs == "exfat" else {"Frag/Big file.bin"}


FIXTURES = ["fat12", "fat16", "fat32", "exfat"]


def live_files(fs):
    d = dict(LIVE)
    if fs == "exfat":
        d.update(EXFAT_ONLY)
    return {k: content(k, v) for k, v in d.items()}


def deleted_files():
    return {k: content(k, v) for k, v in DELETED.items()}
