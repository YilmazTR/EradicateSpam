# EradicateSpam

Moves mail from blocked senders, domains or subject phrases to your spam folder over IMAP. It previews by default and does not permanently delete mail. It blocks what you list; it cannot remove all spam.

There is also a [Chrome extension](extension/README.md) for Gmail and Outlook.com with a visual interface, a review log and undo. The rest of this page covers the command-line tool.

## Run
    python3 eradicatespam.py setup imap.gmail.com you@example.com
    python3 eradicatespam.py block spammer.example
    python3 eradicatespam.py clean            # preview
    python3 eradicatespam.py clean --apply    # move

Use an app password. It is asked for (or read from `ERADICATESPAM_PASSWORD`) and never saved. `eradicatespam.json` holds your address and rules: do not commit it.

Tests: `python3 -m unittest` (no real mailbox).
