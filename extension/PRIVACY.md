# EradicateSpam extension: privacy policy

This describes the Chrome extension in this folder. Before publishing it, add a contact address and host this page at a public URL.

## What it uses

To apply your rules, the extension asks your email service for the sender, recipients, subject, date and folder or labels of inbox messages. It does not request message text or attachments. It uses this only to match your rules, show you the results, and move or restore messages.

## Where it goes

Nowhere except between your browser and your own email service. There is no EradicateSpam server, no analytics, no advertising and no sale or sharing of data. Nobody at EradicateSpam can read your mail.

## What is saved on your device

| Data | Where | How long |
| --- | --- | --- |
| Rules, settings, connected addresses | Chrome's extension storage in your browser profile | Until you delete them |
| Log of matched messages: sender, recipients, subject, dates, original folder or labels, rule and action | Same place, not encrypted by the extension | 30 days by default (7 to 90) |
| IDs of messages already handled, and a count of recent moves | Same place | Needed to avoid acting twice and to enforce limits. Removed when you disconnect or erase |
| Google sign-in token | Managed by Chrome | Until you disconnect |
| Microsoft sign-in tokens | Memory only | Until the browser closes or you disconnect |

Passwords are never seen or saved. Tokens and message details are never written to a log file or the console.

## Your controls

Disconnecting an account deletes its log. **Settings > Erase everything** removes all saved data. You can also withdraw access on [Google's connections page](https://myaccount.google.com/connections) or [Microsoft's permissions page](https://account.live.com/consent/Manage).

## Limited Use

EradicateSpam's use and transfer of information received from Google APIs adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements. Its use of information received through Chrome APIs adheres to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/limited-use), including the Limited Use requirements.
