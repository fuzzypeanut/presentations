"""The revision history over the real service: which revisions it keeps, and what limits it. run-settings.sh changes ages and sizes."""
import base64
import json
import os
import sys
from uuid import uuid4

from settings import actor, other, request, root, write

STORAGE = "org.fuzzypeanut.presentations.member-storage"
NAMES = [f"s{number}" for number in range(12)]


def slide(name, value, notes=""):
    return dict(id=name, elements=[dict(id="a", value=value), dict(id="b", value=0)], notes=notes)


def meta(names):
    return dict(schema=1, title="History", slideIds=names, assetIds=[])


def new(names=NAMES, expected=200, title="History"):
    deck = str(uuid4())
    answer = request("decks", dict(operation="create", id=deck, requestId=str(uuid4()), title=title, slideCount=len(names),
        parts=[dict(key="meta", body=meta(names))] + [dict(key="slide:" + name, body=slide(name, 1)) for name in names]),
        method="POST", expected=expected)
    return deck if expected == 200 else answer


def deck():
    return (root/"history").read_text()


def head():
    return request("decks?id=" + deck())["revision"]


def send(operation="save", revision=None, id=None, expected=200, who=actor, **fields):
    revision = revision or head()
    return request("decks", dict(operation=operation, id=id or deck(), requestId=str(uuid4()), **fields),
                   method="POST", revision=revision, expected=expected, who=who)


def body(name, value, **options):
    notes = options.pop("notes", "")
    return send(parts=[dict(key="slide:" + name, body=slide(name, value, notes))], **options)


def edit(**options):
    """Stores the next revision, with its number on the first slide."""
    return body("s0", head() + 1, **options)


def part(key="slide:s0", at=None, **options):
    return request(f"decks?id={deck()}&part={key}" + (f"&at={at}" if at else ""), **options)


def value(at=None):
    return part(at=at)["elements"][0]["value"]


def versions():
    found, before = [], None
    while True:
        page = request(f"decks?id={deck()}&history=true" + (f"&at={before}" if before else ""))
        found += [item["revision"] for item in page["items"]]
        before = page["before"]
        if not before:
            return found


def paused():
    return request(f"decks?id={deck()}&history=true")["paused"]


def begin():
    write("losses", new(title="Losses"))
    write("history", new())
    for _ in range(20):
        edit()
    assert versions() == [21, 1] and value(1) == 1 and value() == 21 and not paused(), versions()
    # Only a kept revision can be restored: the others may miss parts.
    send("restore", restore=5, expected=404)
    # A member who still works from another revision joins the change. What they started from is there for a while.
    assert value(5) == 5
    send(revision=5, parts=[dict(key="slide:s0", objects=[dict(id="b", value=dict(id="b", value=7))])])
    assert [item["value"] for item in part()["elements"]] == [21, 7]
    send("restore", restore=1)
    assert versions() == [23, 22, 1] and value() == 1 and value(22) == 21
    print("PASS the history keeps what a restore replaces, and not every revision")


def gone():
    """The parts that no kept revision has are deleted."""
    assert versions() == [23, 22, 1]
    assert part(at=5, expected=412)["code"] == "STALE_DECK"
    assert part(at=22)["elements"][0]["value"] == 21 and part("slide:s3", at=5)["elements"][0]["value"] == 1
    # Neither change may be judged by an older part. The first slide is again as it was in revision 1.
    send(revision=5, expected=412, parts=[dict(key="slide:s0", objects=[dict(id="b", value=dict(id="b", value=8))])])
    body("s0", 9, revision=5, expected=412)
    body("s1", 9, revision=5)
    assert versions() == [24, 22, 1]
    print("PASS a member who works from a part that is no longer stored must load it again")


def large():
    # Removing a slide, taking content away and replacing many slides.
    send(parts=[dict(key="slide:s11", body=None), dict(key="meta", body=meta(NAMES[:11]))], slideCount=11)
    assert versions() == [25, 24, 22, 1] and part("slide:s11", at=24)["id"] == "s11"
    body("s2", 1, notes="x" * 9000)
    assert versions() == [26, 24, 22, 1]
    body("s2", 1)
    assert versions() == [27, 26, 24, 22, 1] and len(part("slide:s2", at=26)["notes"]) == 9000
    send(parts=[dict(key="slide:" + name, body=slide(name, 27)) for name in NAMES[:9]])
    assert versions() == [28, 26, 24, 22, 1]
    send(parts=[dict(key="slide:" + name, body=slide(name, 28)) for name in NAMES[:10]])
    assert versions() == [29, 28, 26, 24, 22, 1]
    send("rename", title="History")
    assert versions() == [30, 28, 26, 24, 22, 1]
    print("PASS the history keeps the revision before every large change")


def joined():
    """The other member may edit now, and the revisions are two minutes old."""
    edit(who=other)
    assert versions() == [31, 30, 28, 26, 24, 22, 1]
    for _ in range(3):
        edit(who=other)
    assert versions() == [34, 30, 28, 26, 24, 22, 1]
    print("PASS the work of another member is kept before small changes too")


def losses():
    """The other member may edit now. Several small removals within a minute take new work of the owner away."""
    book = (root/"losses").read_text()
    text = "Words of the owner. " * 35
    for revision, (name, notes, who) in enumerate((("s0", text, actor), ("s1", text, actor), ("s0", "", other), ("s1", "", other)), 1):
        body(name, 1, notes=notes, id=book, revision=revision, who=who)
    # The second removal exceeds the limit together with the first one.
    assert [item["revision"] for item in request(f"decks?id={book}&history=true")["items"]] == [5, 4, 1]
    assert request(f"decks?id={book}&part=slide:s1&at=4")["notes"] == text
    print("PASS the history keeps new work that another member removes at once")


def aged():
    """The revisions are older than the shortest interval."""
    for _ in range(3):
        edit()
    # The state from before the pause, and the first one after it.
    assert versions() == [37, 35, 34, 30, 28, 26, 24, 22, 1], versions()
    print("PASS the history gets another revision after some time")


def crowded():
    """The revisions from before large changes fill their share, and all are new."""
    assert paused()
    known = versions()
    send("restore", restore=1)
    assert versions() == [38] + known[1:]
    print("PASS new large changes do not push out the revisions from before earlier ones, and the history says so")


def freed():
    """The oldest revision from before a large change is older than 30 days."""
    assert not paused()
    kept = [(name, at, part("slide:" + name, at=at)) for at in (1, 24, 26, 28, 30, 34, 35) for name in NAMES[:11]]
    send("restore", restore=28)
    assert versions() == [39, 38, 35, 34, 30, 28, 26, 24, 1], versions()
    part(at=22, expected=412)
    for name, at, before in kept:
        assert part("slide:" + name, at=at) == before
    print("PASS after 30 days the oldest such revision gives way, and the others keep all their parts")


def heavy():
    """Large replaced slides that no kept revision has."""
    book = new(title="Heavy")
    for number in range(1, 15):
        body("s0", number, id=book, revision=number, notes=base64.b64encode(os.urandom(1_900_000)).decode())
    write("heavy", book)


def lighter():
    """They are older than a minute."""
    body("s0", 15, id=(root/"heavy").read_text(), revision=15)


def later():
    """The previous release stored revision 17, which replaced a slide of the kept revision 1."""
    book = (root/"heavy").read_text()
    for number in range(17, 29):
        body("s0", number, id=book, revision=number, notes=base64.b64encode(os.urandom(1_900_000)).decode())


def complete():
    """All replaced slides are older than a minute."""
    book = (root/"heavy").read_text()
    body("s0", 29, id=book, revision=29)
    assert request(f"decks?id={book}&history=true")["items"][-1]["revision"] == 1
    for name in NAMES:
        assert request(f"decks?id={book}&part=slide:{name}&at=1")["elements"][0]["value"] == 1
    send("restore", restore=1, id=book, revision=30)
    assert request(f"decks?id={book}&part=slide:s1")["elements"][0]["value"] == 1
    print("PASS a kept revision is complete after changes by the previous release")


def full():
    """The member has no space left."""
    assert new(expected=413)["code"] == "STORAGE_LIMIT"
    assert request("decks", dict(operation="duplicate", id=str(uuid4()), requestId=str(uuid4()), title="Copy", source=deck()),
                   method="POST", expected=413)["code"] == "STORAGE_LIMIT"
    revision = head()
    edit()
    send("restore", restore=1)
    assert head() == revision + 2 and versions()[0] == revision + 2
    print("PASS a member at the storage limit can still read and edit, and gets no new presentations")


def room():
    """The histories of the member are as large as they can be."""
    spare = new()
    send("delete", id=spare, revision=1)
    revision = request("settings/server", admin=True)["revision"]
    change = lambda value: dict(requestId=str(uuid4()), revision=revision, values={STORAGE: value})
    for wrong in (0, 10_001, "20", 1.5):
        request("settings/server", change(wrong), admin=True, expected=400)
    request("settings/server", change(20), expected=403)
    request("settings/personal", {**change(20), "revision": request()["revision"]}, expected=400)
    request("settings/server", change(20), admin=True)
    assert request("settings/effective")["values"][STORAGE] == dict(value=20, source="server")
    print("PASS the history never uses up the space for presentations, and only a server administrator sets it")


if __name__ == "__main__":
    globals()[sys.argv[1]]()
