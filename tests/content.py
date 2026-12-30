"""Presentation content over the real service: who may read what, and in which amounts."""
from concurrent.futures import ThreadPoolExecutor
import json
import sys
import time
from uuid import uuid4

from settings import other, request, write, root

PICTURE = "removed picture"


def save(deck, revision, *parts, **fields):
    return request("decks", dict(operation="save", id=deck, requestId=str(uuid4()),
                                 parts=[dict(key=key, body=body) for key, body in parts], **fields), method="POST", revision=revision)


def comment(deck, who=None, expected=200, **fields):
    options = dict(who=who) if who else {}
    request("decks", dict(operation="comment", id=deck, requestId=str(uuid4()), comment=dict(id=str(uuid4()), **fields)),
            method="POST", expected=expected, **options)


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
    for name in ("first", "second"):
        comment(deck, slideId=name, body=f"about the {name} slide")
    save(deck, 1, ("slide:first", slide("also removed")))
    save(deck, 2, ("slide:first", slide("public")), ("slide:second", None), ("meta", meta(["first"], ["kept"])), slideCount=1)
    write("shared", deck)
    # What nobody could open is refused, and the list of slides decides how many there are.
    def attempt(described, first, expected):
        name = str(uuid4())
        request("decks", dict(operation="create", id=name, requestId=str(uuid4()), title="Checked", slideCount=7, parts=[
            dict(key="meta", body=described), dict(key="slide:first", body=first)]), method="POST", expected=expected)
        return name
    for described in ([], dict(title="Checked"), meta([], []), meta("first", []), meta([str(number) for number in range(1001)], [])):
        attempt(described, slide(""), 400)
    for first in ([], "text", dict(id="first"), dict(id="first", elements={})):
        attempt(meta(["first"], []), first, 400)
    assert request("decks?id=" + attempt(meta(["first"], []), slide(""), 200))["slideCount"] == 1
    print("PASS only parts that can be opened are saved")


def every_slide():
    """A change of all slides of the largest presentation arrives as a whole, or not at all."""
    deck, names = str(uuid4()), [f"s{number}" for number in range(1000)]
    def parts(text):
        return [("meta", dict(meta(names, []), size=text))] + [("slide:" + name, dict(id=name, elements=[], notes=text)) for name in names]
    request("decks", dict(operation="create", id=deck, requestId=str(uuid4()), title="All slides", slideCount=1000,
                          parts=[dict(key=key, body=body) for key, body in parts("")]), method="POST")
    for revision, text in enumerate(("small", "n" * 2500, "m" * 2500), 1):
        started = time.monotonic()
        save(deck, revision, *parts(text))
        print(f"   1000 slides with {len(text)} characters each: {time.monotonic() - started:.1f}s", flush=True)
    # Another part changed since, so each slide is compared with the revision that this member saw.
    save(deck, 4, ("asset:other", dict(id="other", chunks=1)))
    started = time.monotonic()
    save(deck, 4, *parts("later")[1:])
    print(f"   after a change by another member: {time.monotonic() - started:.1f}s", flush=True)
    assert request(f"decks?id={deck}&part=slide:s999")["notes"] == "later"
    request("decks", dict(operation="save", id=deck, requestId=str(uuid4()), parts=[dict(key=key, body=body) for key, body in parts("") + [("slide:more", None)]]),
            method="POST", revision=6, expected=400)
    print("PASS every slide can change in one save", flush=True)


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
    # The names of removed slides and pictures are not in the answer, and their discussions are not shown.
    assert reads("&sync=true&at=1")["parts"] == ["meta", "slide:first"]
    assert [entry["body"] for entry in reads("&comments=first")["items"]] == ["about the first slide"]
    assert reads("&comments=second") == reads("&comments=unknown") == dict(items=[])
    # The owner still has all of it.
    assert "slide:second" in request(path + "&sync=true&at=1")["parts"]
    removed = request(path + "&comments=second")["items"]
    assert [entry["body"] for entry in removed] == ["about the second slide"]
    if role == "commenter":
        comment((root/"shared").read_text(), who=other, expected=404, parent=removed[0]["id"], body="a reply")
        comment((root/"shared").read_text(), who=other, expected=404, slideId="second", body="a new discussion")
    assert len(request(path + "&history=true")["items"]) == 3
    assert request(path + "&part=slide:first&at=1")["notes"] == "removed notes"
    assert request(path + "&part=slide:second&at=2")["notes"] == "removed slide"
    assert request(path + "&part=chunk:old:0&at=1") == PICTURE
    print(f"PASS a {role} reads the present presentation, without earlier or removed content")


def abandoned():
    """The caller holds a lock on the table. Eight requests ask for the library, and leave before there is an answer."""
    def ask(_):
        try:
            request("decks", timeout=4)
        except (OSError, AssertionError):
            pass
    with ThreadPoolExecutor(8) as pool:
        list(pool.map(ask, range(8)))


def stopped():
    """The caller stops the database while this request waits in it."""
    started = time.monotonic()
    request("decks", expected=503, timeout=100)
    waited = time.monotonic() - started
    assert 50 < waited < 80, waited


def locked():
    """The caller holds a lock on the table for longer than the service waits."""
    started = time.monotonic()
    request("decks", expected=503)
    waited = time.monotonic() - started
    assert waited < 14, waited


def star():
    request("decks", dict(operation="star", id=(root/"shared").read_text(), requestId=str(uuid4()), starred=True), method="POST")


def groups():
    """The caller shared content with more groups than Authorization is asked for at once."""
    for view in ("shared", "recent"):
        assert request("decks?view=" + view, who=other)["items"]
    print("PASS many shared groups do not end the lists of other members")


def inserted():
    """Content of another application (platform PRD 0101). run-settings.sh counts the audit records."""
    def content(name="one", **fields):
        return {**dict(id=name, type="content", interface="fp.content.provider", major=1, provider="org.example.sheets", source="Sheets",
                       reference="a-1", live=False, alt="Costs", title="Costs", takenAt="2026-12-30T10:00:00.000Z", outdated=False,
                       table=dict(columns=1, rows=[[dict(text="5")]]), picture=None, x=0, y=0, w=100, h=50, rotation=0, opacity=1), **fields}
    deck = str(uuid4())
    request("decks", dict(operation="create", id=deck, requestId=str(uuid4()), title="Inserted", slideCount=1, parts=[
        dict(key="meta", body=meta(["first"], [])), dict(key="slide:first", body=slide("content"))]), method="POST")
    # Inserted, moved, refreshed, another one, one removed.
    for revision, elements in enumerate(([content()], [content(x=5)], [content(takenAt="2026-12-31T10:00:00.000Z")],
                                         [content(takenAt="2026-12-31T10:00:00.000Z"), content("two", live=True, title=None, takenAt=None, table=None)],
                                         [content("two", live=True, title=None, takenAt=None, table=None)]), 1):
        save(deck, revision, ("slide:first", dict(id="first", elements=elements, notes="")))
    # In a layout and in a master, which are in the part meta, and once more without a change of it.
    pages = {**meta(["first"], []), "layouts": [dict(id="layout", masterId="master", elements=[content("three")])]}
    for revision, page in enumerate((pages, {**pages, "masters": [dict(id="master", elements=[content("four")])]}, {**pages, "layouts": []}), 6):
        save(deck, revision, ("meta", page))
    assert [item["operation"] for item in request(f"decks?id={deck}&history=true")["items"]][0] == "save"


def audited():
    """The next start of the service delivers its audit records to the stub below."""
    config = json.loads((root/"application.json").read_text())
    write("application.json", {**config, "audit": {**config["audit"], "origin": "https://fp-client:8444"}})


def audit():
    """Platform Audit, which never takes the oldest record."""
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import ssl
    never = []

    class Stub(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_):
            pass

        def do_POST(self):
            event = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            never[:] = never or [event["id"]]
            self.send_response(409 if event["id"] in never else 201)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"{}")

    server = ThreadingHTTPServer(("", 8444), Stub)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(root/"tls.crt", root/"tls.key")
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    server.serve_forever()


if __name__ == "__main__":
    {"abandoned": abandoned, "audit": audit, "audited": audited, "groups": groups, "star": star, "stopped": stopped, "locked": locked, "inserted": inserted, "prepare": prepare, "every_slide": every_slide, "readers": lambda: readers(sys.argv[2])}[sys.argv[1]]()
