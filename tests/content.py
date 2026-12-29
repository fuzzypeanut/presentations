"""Presentation content over the real service: who may read what, and in which amounts."""
import json
import sys
from uuid import uuid4

from settings import other, request, write, root

PICTURE = "removed picture"


def save(deck, revision, *parts, **fields):
    return request("decks", dict(operation="save", id=deck, requestId=str(uuid4()),
                                 parts=[dict(key=key, body=body) for key, body in parts], **fields), method="POST", revision=revision)


def slide(name):
    return dict(id="first", elements=[], notes=name)


def meta(slides, assets):
    return dict(schema=1, title="Shared", slideIds=slides, assetIds=assets)


def prepare():
    deck = str(uuid4())
    request("decks", dict(operation="create", id=deck, requestId=str(uuid4()), title="Shared", slideCount=2, parts=[
        dict(key=key, body=body) for key, body in (
            ("meta", meta(["first", "second"], ["old", "kept"])), ("slide:first", slide("removed notes")), ("slide:second", slide("removed slide")),
            ("asset:old", dict(id="old", chunks=1)), ("chunk:old:0", PICTURE), ("asset:kept", dict(id="kept", chunks=1)), ("chunk:kept:0", "kept"))]),
        method="POST")
    save(deck, 1, ("slide:first", slide("also removed")))
    save(deck, 2, ("slide:first", slide("public")), ("slide:second", None), ("meta", meta(["first"], ["kept"])), slideCount=1)
    write("shared", deck)


def readers(role):
    path = "decks?id=" + (root/"shared").read_text()

    def reads(query="", **options):
        return request(path + query, who=other, **options)

    assert reads()["role"] == role and reads()["revision"] == 3
    assert reads("&part=slide:first")["notes"] == "public"
    # A part that is still the same can be read at the revision with which the reading began.
    assert reads("&part=chunk:kept:0&at=1") == reads("&part=chunk:kept:0") == "kept"
    assert reads("&history=true", expected=403)["code"] == "ACCESS_DENIED"
    for key in ("meta", "slide:first", "slide:second", "asset:old", "chunk:old:0"):
        assert reads(f"&part={key}&at=1", expected=412)["code"] == "STALE_DECK"
    reads("&part=slide:first&at=2", expected=412)
    for key in ("slide:second", "asset:old", "chunk:old:0"):
        reads("&part=" + key, expected=404)
    assert "slide:first" in reads("&sync=true&at=1")["parts"]
    # The owner still has all of it.
    assert len(request(path + "&history=true")["items"]) == 3
    assert request(path + "&part=slide:first&at=1")["notes"] == "removed notes"
    assert request(path + "&part=slide:second&at=2")["notes"] == "removed slide"
    assert request(path + "&part=chunk:old:0&at=1") == PICTURE
    print(f"PASS a {role} reads the present presentation, without earlier or removed content")


if __name__ == "__main__":
    {"prepare": prepare, "readers": lambda: readers(sys.argv[2])}[sys.argv[1]]()
