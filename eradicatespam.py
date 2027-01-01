#!/usr/bin/env python3
"""EradicateSpam: move mail from blocked senders to your spam folder over IMAP.

Dry run by default. Nothing is ever permanently deleted by this program.
"""
import argparse
import email
import getpass
import imaplib
import json
import os
import re
import sys
from email.header import decode_header, make_header
from email.utils import parseaddr

CONFIG = "eradicatespam.json"
EMPTY = {"host": "", "user": "", "spam_folder": "",
         "block_senders": [], "block_domains": [], "block_subjects": [], "allow": []}


def load_config(path):
    config = json.loads(json.dumps(EMPTY))
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            config.update(json.load(f))
    return config


def save_config(path, config):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(config, f, indent=2, ensure_ascii=False)


def decode(value):
    try:
        return str(make_header(decode_header(value or "")))
    except (ValueError, LookupError, UnicodeError):
        return value or ""


def match(config, from_header, subject):
    """Return why a message is blocked, or None. The allow list always wins."""
    address = parseaddr(decode(from_header))[1].lower()
    domain = address.rpartition("@")[2]

    def domain_in(entries):
        return any(domain == d or domain.endswith("." + d) for d in (e.lower().lstrip("@") for e in entries))

    allow = [a.lower() for a in config["allow"]]
    if address in allow or (domain and domain_in(a for a in allow if "@" not in a.lstrip("@"))):
        return None
    if address and address in (s.lower() for s in config["block_senders"]):
        return "blocked sender " + address
    if domain and domain_in(config["block_domains"]):
        return "blocked domain " + domain
    title = decode(subject).casefold()
    for phrase in config["block_subjects"]:
        if phrase and phrase.casefold() in title:
            return f"subject contains '{phrase}'"
    return None


def find_spam_folder(imap):
    """Use the folder the server itself marks as \\Junk."""
    status, lines = imap.list()
    if status == "OK":
        for line in lines:
            text = line.decode(errors="replace") if isinstance(line, bytes) else str(line)
            if "\\junk" in text.lower():
                found = re.search(r'"([^"]*)"\s*$', text)
                return found.group(1) if found else text.split()[-1]
    return None


def scan(imap, config, limit=500):
    status, _ = imap.select("INBOX")
    if status != "OK":
        raise RuntimeError("Cannot open the inbox.")
    status, data = imap.uid("SEARCH", None, "ALL")
    if status != "OK":
        raise RuntimeError("Cannot search the inbox.")
    hits = []
    for uid in data[0].split()[-limit:]:
        status, parts = imap.uid("FETCH", uid, "(BODY.PEEK[HEADER.FIELDS (FROM SUBJECT)])")
        if status != "OK" or not parts or not isinstance(parts[0], tuple):
            continue
        msg = email.message_from_bytes(parts[0][1])
        reason = match(config, msg.get("From"), msg.get("Subject"))
        if reason:
            hits.append((uid, decode(msg.get("From")), decode(msg.get("Subject")), reason))
    return hits


def move(imap, uids, folder):
    """Move only the listed messages, using a method that cannot touch any others."""
    caps = {c.upper() for c in imap.capabilities}
    if "MOVE" not in caps and "UIDPLUS" not in caps:
        raise RuntimeError("This mail server cannot move single messages safely. Nothing was changed.")
    target = '"%s"' % folder.replace("\\", "\\\\").replace('"', '\\"')
    moved = 0
    for uid in uids:
        if "MOVE" in caps:
            ok = imap.uid("MOVE", uid, target)[0] == "OK"
        else:
            ok = imap.uid("COPY", uid, target)[0] == "OK"
            if ok:
                imap.uid("STORE", uid, "+FLAGS", "(\\Deleted)")
                imap.uid("EXPUNGE", uid)
        moved += ok
    return moved


def connect(config):
    password = os.environ.get("ERADICATESPAM_PASSWORD") or getpass.getpass("App password: ")
    imap = imaplib.IMAP4_SSL(config["host"], timeout=60)
    imap.login(config["user"], password)
    # Servers may advertise more capabilities after login.
    status, data = imap.capability()
    if status == "OK":
        imap.capabilities = tuple(data[-1].decode().upper().split())
    return imap


def main(argv=None):
    p = argparse.ArgumentParser(description="Move unwanted email to your spam folder.")
    p.add_argument("--config", default=CONFIG)
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("setup", help="save your mail server and address (never the password)")
    s.add_argument("host", help="for example imap.gmail.com")
    s.add_argument("user", help="your email address")
    s.add_argument("--spam-folder", default="", help="only if it is not detected")
    for name in ("block", "allow", "unblock"):
        s = sub.add_parser(name)
        s.add_argument("value", help="address, domain, or a subject phrase with --subject")
        if name != "allow":
            s.add_argument("--subject", action="store_true")
    sub.add_parser("rules", help="show your lists")
    s = sub.add_parser("clean", help="preview, and with --apply move, blocked mail")
    s.add_argument("--apply", action="store_true")
    s.add_argument("--limit", type=int, default=500, help="newest messages to check")
    args = p.parse_args(argv)
    config = load_config(args.config)

    if args.cmd == "setup":
        config.update(host=args.host, user=args.user, spam_folder=args.spam_folder)
    elif args.cmd in ("block", "allow", "unblock"):
        value = args.value.strip()
        if not getattr(args, "subject", False):
            value = value.lower().lstrip("@")
        if not value:
            p.error("The value is empty.")
        key = ("allow" if args.cmd == "allow" else "block_subjects" if args.subject
               else "block_senders" if "@" in value else "block_domains")
        if args.cmd == "unblock":
            if value not in config[key]:
                print("That entry is not in the list.")
                return 1
            config[key].remove(value)
        elif value not in config[key]:
            config[key].append(value)
    elif args.cmd == "rules":
        print(json.dumps({k: v for k, v in config.items() if k.startswith(("block", "allow"))}, indent=2))
        return 0
    else:
        if not config["host"] or not config["user"]:
            print("Run setup first.", file=sys.stderr)
            return 1
        if args.limit < 1:
            p.error("--limit must be at least 1.")
        try:
            imap = connect(config)
            try:
                hits = scan(imap, config, args.limit)
                for _uid, sender, subject, reason in hits:
                    print(f"{sender} | {subject} ({reason})")
                print(f"{len(hits)} message(s) match your rules.")
                if hits and args.apply:
                    folder = config["spam_folder"] or find_spam_folder(imap)
                    if not folder:
                        raise RuntimeError("No spam folder found. Run setup again with --spam-folder.")
                    print(f"Moved {move(imap, [h[0] for h in hits], folder)} to {folder}.")
                elif hits:
                    print("Preview only. Add --apply to move them.")
            finally:
                imap.logout()
        except (imaplib.IMAP4.error, OSError, RuntimeError) as exc:
            print(f"Mail error: {exc}", file=sys.stderr)
            return 1
        return 0
    save_config(args.config, config)
    print("Saved.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
