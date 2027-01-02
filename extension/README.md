# EradicateSpam for Chrome

A Chrome extension that moves unwanted email to Spam or Trash using rules you write. It works through the official Gmail and Microsoft Graph APIs, checks messages on your device, logs every move and lets you undo it. It never permanently deletes email.

**Status:** version 0.1. Every screen has been tested in Chromium with the built-in sample mailbox. The Gmail and Outlook integrations pass automated tests against simulated servers, but have **not yet been tried with live accounts**, because that needs client IDs only the project owner can create.

## Try it

Needs Node 22 or newer.

```sh
cd extension
npm ci
npm run build
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Choose **Load unpacked** and select `extension/dist`.
3. On the page that opens, choose **Try the sample mailbox**. It uses made-up messages and contacts nobody.

On the dashboard, **Receive sample mail** pretends new mail has arrived so you can watch automation work.

## Connect real accounts

Copy `.env.example` to `.env`, add one or both IDs, run `npm run build`, and reload the extension. The build prints your extension ID and Microsoft redirect address.

**Gmail**
1. In [Google Cloud](https://console.cloud.google.com/), create a project and enable the Gmail API.
2. Set up the OAuth consent screen, add the `gmail.modify` scope, and add yourself as a test user.
3. Create an OAuth client ID of type **Chrome extension** using the extension ID from the build. Put it in `GOOGLE_CLIENT_ID`.

**Outlook.com and Hotmail**
1. In [Microsoft Entra](https://entra.microsoft.com/), register an app that supports **personal Microsoft accounts**.
2. Add the redirect address from the build as platform type **Single-page application**. Other types will not work.
3. Add the delegated Microsoft Graph permission `Mail.ReadWrite`. Put the Application (client) ID in `MICROSOFT_CLIENT_ID`. No client secret is needed; do not create one.

Use a test account first.

| Variable | Needed for |
| --- | --- |
| `GOOGLE_CLIENT_ID` | Gmail |
| `MICROSOFT_CLIENT_ID` | Outlook.com and Hotmail |
| `EXTENSION_KEY` | Optional. Replaces the shared development extension ID with your own |

## What is supported

| | Gmail | Outlook.com, Hotmail, Live, MSN |
| --- | --- | --- |
| Sender, domain and subject rules | Yes | Yes |
| Alias rules | When the alias is in To, Cc or the delivery headers | When the alias is in To or Cc |
| Move to Spam or Trash | Yes | Yes (Junk Email, Deleted Items) |
| Undo | Yes, including labels | Yes, to the original folder |
| Number of accounts | One | Several |
| Browser | Google Chrome | Chrome; other Chromium browsers untested |

### Limits

- Work and school Microsoft accounts, Yahoo, iCloud and other services are not supported. For those with IMAP, see the [command-line tool](../README.md).
- Only the inbox is checked, every few minutes while Chrome is running. A message may appear before it is moved.
- Undo works only while the service still has the message. Gmail empties Spam and Trash after about 30 days; [Outlook.com keeps Deleted Items for 30 days](https://support.microsoft.com/en-us/outlook/mail/recover-and-restore-deleted-items-in-outlook) and may clear Junk Email [sooner](https://support.microsoft.com/en-us/outlook/mail-goes-to-the-junk-folder-by-mistake).
- Rules match the address a message claims to be from, which spammers can fake. The extension does not judge whether mail is spam.
- Microsoft may ask you to sign in again after a browser restart or [after 24 hours](https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens).

## Permissions

Asked for at installation:

| Permission | Why |
| --- | --- |
| `identity` | Opens Google's and Microsoft's own sign-in pages |
| `storage` | Saves rules, settings and the log in your browser |
| `alarms` | Checks for new mail every few minutes |

Asked for only when you connect an account or turn on notifications:

| Permission | Why |
| --- | --- |
| `gmail.googleapis.com`, `oauth2.googleapis.com` | Read headers and move messages in Gmail; cancel access when you disconnect |
| `graph.microsoft.com`, `login.microsoftonline.com` | The same for Outlook |
| `notifications` | Optional alerts that show counts only |
| Google `gmail.modify` | Needed to move messages. Google's wording also mentions composing and sending; the extension has no code for that |
| Microsoft `Mail.ReadWrite` | The [smallest permission that can move messages](https://learn.microsoft.com/en-us/graph/api/message-move?view=graph-rest-1.0) |

It does not read or change any web page. See [PRIVACY.md](PRIVACY.md).

## Safety rules

- New rules default to **Mark for review**, and automation starts off.
- Turning on automation, or a rule that moves mail, needs confirmation.
- Automation ignores mail that arrived before you turned it on.
- If more than 25 messages match in one check, or moves would pass 100 in 24 hours, none of them move and automation switches off. You can change both limits.
- If rules disagree, the gentlest action wins. Protected senders are never touched.
- A restored or kept message is never acted on again.

## Development

| Command | What it does |
| --- | --- |
| `npm run check` | Type check, unit tests and build |
| `npm run test:e2e` | Browser tests, including accessibility. Run `npx playwright install chromium` once first |
| `npm run package` | Builds `dist-store` for the Chrome Web Store, without the development key |

```
src/core        Rules, matching, conflicts, saved data. No browser or provider code
src/providers   One folder per email service, behind the MailProvider interface
src/background  The engine: consent, limits, moving, undo
src/ui          The five screens and the toolbar popup
```

To add a service, implement `MailProvider` in `src/providers/types.ts`, describe it in `registry.ts`, and create it in `background/main.ts`. The interface has no delete method on purpose.

## Before publishing

- Google treats `gmail.modify` as a [restricted scope](https://developers.google.com/workspace/gmail/api/auth/scopes), so a public release needs Google's OAuth verification. Until then only listed test users can connect.
- Upload the store build once to get its permanent extension ID, then create client IDs and a redirect address for that ID.
- Host the privacy policy and complete the Chrome Web Store privacy form.
