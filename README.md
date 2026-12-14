# Automatic EML Saver

**An automatic local email archive for Mozilla Thunderbird.**

[Русская документация](README.ru.md) · [Privacy policy](PRIVACY.md) · [Build from source](#build-from-source)

![Version](https://img.shields.io/github/v/release/White-Tiger-PX/automatic-eml-saver) ![Thunderbird](https://img.shields.io/badge/Thunderbird-157%2B-orange) ![Languages](https://img.shields.io/badge/languages-EN%20%7C%20RU-lightgrey)

Automatic EML Saver exports email to ordinary `.eml` files, including the original message headers, body and embedded attachments. Store your archive on a local disk or external drive, organize it by mailbox or sender, and optionally move older, verified messages to Trash. The exported files can be opened outside the original Thunderbird profile.

> **Safety first:** automatic deletion is disabled on a fresh installation. Test exports and keep a separate backup before enabling it. An archive on one disk is not a complete backup strategy.

## Features at a glance

| Feature | What it does |
| --- | --- |
| Incoming and outgoing mail | Automatically exports new mail received by Thunderbird and messages actually sent from it. |
| Bulk export | Exports existing mail across accounts and ordinary folders. |
| Flexible destination | Uses Thunderbird's download folder or a separate folder selected with the system folder picker. |
| Folder organization | Groups by account, sender, both or neither. |
| File names | Custom templates with date, sender, subject and other fields. |
| Attachments | Embedded in EML; optionally also saved as separate files. |
| Duplicate prevention | SHA-256 history helps prevent exporting identical raw messages again. |
| Retention | Independent read/unread rules and verified EML copies before moving to Trash. |
| Languages | English and Russian; automatic system-language detection and manual override. |

## What's new in 1.0.2

Automatic incoming export now also checks Inbox folders at startup (after about a minute) and hourly, even with automatic deletion disabled. Messages that appeared after delayed synchronization no longer need a new-mail event to be archived. The catch-up saves and verifies up to 16 previously unconfirmed messages per pass, without moving them. For recovered mail, any applicable retention clock cannot begin before the newly verified export.

## What's new in 1.0.1

- Read-message retention now starts when the message is observed as read, not when it was archived. Marking it unread resets that clock.
- Sent mail and conversations containing both incoming and outgoing mail are protected by default. The two protections have separate opt-outs.
- Thread verification follows message references in both directions, including from a sent reply back to the original incoming message. If verification is unavailable, the extension leaves the message in place and shows the reason in the retention summary.

## Installation

1. Download `Automatic-EML-Saver-1.0.2.xpi` from [Releases](https://github.com/White-Tiger-PX/automatic-eml-saver/releases/latest).
2. In Thunderbird open **Tools → Add-ons and Themes** (or the main menu → Add-ons and Themes).
3. Click the gear icon, choose **Install Add-on From File**, and select the XPI.
4. Review the permission prompt. This build uses a privileged Experiment API, so Thunderbird can request full access to Thunderbird and the computer. Install only if you trust the source.
5. Open the extension's preferences from Add-ons and Themes or its toolbar action. The header shows the version reported by the installed add-on.

The manifest declares Thunderbird 157.0 as its minimum version. Other operating systems and future Thunderbird releases are not yet independently verified. The export and read-only retention preview have been checked with Thunderbird 161.0 on Windows.

## Configuration

Settings are saved automatically. The settings screenshots below are from Automatic EML Saver running in an isolated Thunderbird 161 profile with no mail accounts and example paths.

### 1. Language

At first use, the extension selects Russian for a Russian system locale, otherwise English. If the system locale cannot be read, it falls back to Thunderbird's interface locale. Select **English**, **Русский**, or **Automatic** in the settings at any time.

### 2. Automatic saving

Enable incoming mail, outgoing mail, or both. Received mail is handled when Thunderbird reports new messages, including messages arriving in other folders. Sent mail is handled after a successful send from Thunderbird. These options do not retrospectively export old mail: use bulk export for that.

### 3. Destination folder

![Destination settings](docs/images/destination-en.png)

Choose one of two modes:

- **Thunderbird's standard download folder:** the extension uses the current global download location. The change button opens a folder picker and changes that global preference, including other downloads.
- **Custom archive folder:** choose an independent directory on any accessible drive. Other Thunderbird downloads are unaffected. If this directory is unavailable, the export fails instead of silently falling back elsewhere.

An optional relative subfolder (for example `Mail/Archive`) can be added in either mode. Leave it empty to save directly to the chosen directory. A destination change affects future exports only; it does not move previously exported EML files or reset history. The path in the illustration is an example, not Thunderbird's actual default location on every system.

### 4. Folder organization and file naming

![Folder organization settings](docs/images/organization-en.png)

Assuming the archive root is `Email`, the following combinations are possible:

| Account grouping | Sender grouping | Example |
| --- | --- | --- |
| Off | Off | `Email/message.eml` |
| On | Off | `Email/me@example.com/message.eml` |
| Off | On | `Email/sender@example.com/message.eml` |
| On | On | `Email/me@example.com/sender@example.com/message.eml` |

The file-name template can be changed independently. Example:

```text
${date_custom} ${sender_email} ${subject}
```

```text
2026-10-04 07-15-23 sender@example.com Order 123.eml
```

The `.eml` extension is appended automatically. Invalid filename characters are replaced, and name collisions are resolved with unique filenames. Supported variables:

| Variable | Meaning |
| --- | --- |
| `${date}`, `${date_custom}` | Formatted date; save-event time for new mail, message date for bulk export |
| `${sender}`, `${sender_email}` | Sender display name and address |
| `${recipient}`, `${recipient_email}` | First recipient in To |
| `${subject}` | Message subject |
| `${account}` | Mail account's email identity |
| `${folder}` | Thunderbird folder name |
| `${message_id}` | Message-ID without angle brackets |

For date formatting, `%Y-%m-%d_%H-%M-%S` produces `2026-10-04_07-15-23`. The date format reference and a live filename preview are available in settings. The date used in a filename is independent of the date chosen for automatic deletion.

### 5. Attachments

The EML archive contains the original MIME message, including embedded attachments. If enabled, the extension additionally exports attachments with filename extensions as separate files. Choose whether the attachment folder sits next to the emails or before the account/sender subfolders in a shared tree. The folder name is configurable (default `Attachments`). Extensionless attachments are skipped only for separate extraction; they remain in the original EML. The preview shows the selected folder layout.

### 6. Automatic deletion of saved messages

![Retention rules](docs/images/retention-en.png)

Retention is optional. When enabled, matching messages are moved to the real Trash folder of the same account, not directly permanently deleted by the extension. IMAP moves may synchronize to the server; server or Thunderbird settings may subsequently empty Trash.

**Read and unread rules:** each can be turned on or off independently. Set a positive integer in minutes, hours, days, weeks, months (30 days each), or years (365 days each). The current read status is checked, not the status at export. For read messages, the timer starts at the observed read event, or at the first cleanup check that sees the message as read if that event was not recorded. Marking it unread resets this clock.

**Date basis for unread messages:** count from successful EML export (recommended) or from the original message date. Old messages may already meet the age threshold with the latter mode.

**Check frequency:**

| Shortest enabled rule | Adaptive scheduled interval |
| --- | --- |
| 1 minute | 1 minute |
| 5 minutes | 5 minutes |
| 30 minutes | 30 minutes |
| 1 hour or more | 60 minutes |

Adaptive mode is the default. Manual mode accepts 1–60 minutes; its initial value is 5 minutes. New received messages request an extra automatic check after processing, even if incoming export is disabled. Rapid arrivals are coalesced, with at least one minute between automatic sweep starts. Startup and retention changes also request checks. The schedule is approximate: Thunderbird must be open, and a lengthy export or check may delay execution. A message is never intentionally moved before its retention deadline. No automatic checks are scheduled when retention is disabled or neither rule is enabled.

**Verification before moving:** the extension requires a completed export receipt, the expected EML file size and SHA-256 on disk, an unambiguous message in its original folder, and matching content: either the exact original bytes or the same mail headers and body after accounting for Thunderbird's local metadata. Drafts, templates, outbox, Trash and their subfolders are excluded; starred messages are protected by default. If separate attachment export was enabled and failed, no deletion receipt is created for that export. If the archive is unavailable, changed, or unverified, the message stays in place. The extension cannot guarantee a second independent backup or prevent external changes to the archive after verification.

**Safe setup:**

1. Export a small test mailbox, and verify that the EML opens with its attachments.
2. With automatic deletion still disabled, set the retention rules and run **Preview without deleting**. The preview does not move messages.
3. Enable automatic deletion only after reviewing the result. Changes save automatically; there is no separate Apply button.
4. For archives from early development builds that lack export receipts, disable automatic deletion and use **Prepare previously saved messages**. This may export additional copies rather than assuming old hashes prove the files still exist.

### 7. Bulk export

Use **Save all current messages** to archive existing mail across accounts and ordinary folders. Progress includes message counts, duplicates, attachment counts and errors. The local SHA-256 history retains up to 100,000 hashes; it is not a guarantee of lifetime duplicate detection. **Clear export history** does not remove EML files or mail, but removes export receipts and can cause duplicate exports. Use it only when intentional.

## Privacy and permissions

Email is processed locally by Thunderbird and written to the selected archive. There is no extension telemetry or external upload endpoint in the shipped source. Mail account synchronization continues to be performed by Thunderbird. Settings, hash history and export receipts stay in extension-local storage; export receipts include local paths and message/account identifiers. They are not bundled in the XPI.

The privileged `archiveFiles` Experiment enables system folder selection, local file writes, OS locale detection and verification of archived file contents. This is why Thunderbird may show a broad permission warning. See the [privacy policy](PRIVACY.md). Review `src/archive-api.js` and `src/background.js` before installing if you want to understand the implementation.

## Build from source

No package manager, external libraries or network access are required. With Python 3 installed:

```sh
python build.py
```

This produces `Automatic-EML-Saver-1.0.2.xpi` with `manifest.json` at the archive root and prints its SHA-256. For development, inspect `src/` and use the extension debugger in Thunderbird. Run the scheduler and retention tests with Node.js:

```sh
node tests/scheduler.test.cjs
node tests/retention.test.cjs
node tests/recovery.test.cjs
```

The tests do not connect to a real mailbox. Test the public build in a disposable Thunderbird profile before using retention on important mail.

## Feedback and contributions

I use this extension myself. Please share feedback, feature requests and bug reports in [Issues](https://github.com/White-Tiger-PX/automatic-eml-saver/issues). Include your Thunderbird version, OS, extension version, steps to reproduce and expected/actual behavior. Remove personal addresses, mail contents and private paths from screenshots and logs.

If you need another language or want to adapt the extension to your workflow, you can ask an AI assistant to help translate or modify the readable source. Review and test any changes before installing. If something is wrong, report it and I'll try to fix it.
