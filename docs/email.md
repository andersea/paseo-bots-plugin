<a id="使用-paseo-bots-邮箱"></a>

# Email in Paseo Bots

Connect once on the Paseo host. **Bots on that host share connected mailboxes.** Under **Settings → Plugins → Paseo Bots → General → Chat features**, **Email in chat** is on by default. Turning it off leaves existing automations and queued messages running.

<a id="从聊天开始"></a>

## Start in chat

Ask in your Bot’s main chat. Enter credentials only on the setup card or the provider’s sign-in page. Confirm the mailbox, folder, filters and instructions before enabling an event.

- “Help me connect my Outlook mailbox, work@example.com.”
- “Rename my work mailbox to Accounting.”
- “Notify me when billing@example.com sends mail with ‘invoice’ in the subject to the Accounting inbox.”
- “When an invoice arrives, draft a forward to finance@example.com with the invoice month at the top.”

<a id="在设置里连接邮箱"></a>

## Connect a mailbox in settings

Open **Settings → Plugins → Paseo Bots → Connect apps → Email → Connect email**. Enter your address, check the provider and wait for verification after sign-in. Select Microsoft 365 manually for a custom domain if needed.

![Connected accounts and their status](assets/email/mail-settings.png)

| Provider | What to enter |
| --- | --- |
| Outlook.com or Microsoft 365 | Enter the device code shown by Paseo on Microsoft’s sign-in page. |
| Gmail or iCloud Mail | Generate an app password in your provider’s account settings. |
| QQ Mail or 163 Mail | Enable IMAP and SMTP, then generate a client authorization code. |
| Other IMAP accounts | Enter the IMAP host, port and credentials. Configure SMTP to send mail. |

![Email address, provider and IMAP settings](assets/email/mail-connect.png)

### Outlook.com and Microsoft 365

Before starting the Paseo daemon, set `PASEO_BOTS_MICROSOFT_CLIENT_ID` in its environment. Use the application ID of an Entra public client supporting personal and organizational accounts with public client flows enabled. Device sign-in uses global Microsoft endpoints and needs no client secret.

Sign-in requests `User.Read`, `Mail.Read` and `offline_access`. Grant `Mail.Send` separately to send, and `Mail.ReadWrite` to mark messages as read or move them to Trash.

<a id="在设置里授权-bot"></a>

## Set review rules

Open the account’s **Manage → Account actions**. Choose **Enable sending** or **Authorize mail changes** when the provider requires it. Under **Skip review**, choose a Bot and the actions it may perform without confirmation. These settings apply to this mailbox only.

By default, only marking specific messages as read skips review. Bulk changes, moving mail to Trash and sending require confirmation. Chat, scheduled tasks and email events have separate sending exemptions. **Messages with attachments always require confirmation.**

![Mailbox settings for a Bot](assets/email/mail-permissions.png)

<a id="在聊天里管理邮件"></a>

## Manage mail in chat

Specify the mailbox and folder when more than one matches. Search and reading work without an event task.

- “Find invoices from the last seven days in Accounting. Read and summarize the newest one.” Reading leaves the unread flag unchanged.
- “Move that message to Trash.” Check the folder, sender, subject and date on the review card.
- “Mark all unread messages in this inbox as read.” Check the preview count. Messages stay in the folder and later arrivals are excluded.

<a id="设置默认邮箱"></a>

## Choose a default sender

Under **Bot settings → Role → Default mailbox**, choose an account with sending enabled. Without a default, choose on the review card. Naming a unique sender can prefill it. If the default is unavailable, reconnect or choose another. Changing or clearing the default invalidates pending drafts. Searches and events keep their own mailbox and folder.

![Default mailbox in the Bot’s role settings](assets/email/default-mailbox.png)

<a id="发信和审核邮件操作"></a>

## Review a send or change

> Email this week’s progress to team@example.com.

1. Check the sender, all recipients, subject, body and attachments. Find scheduled and event drafts in the Bot’s main chat. For changes to existing mail, verify the mailbox and selected messages.
2. Confirm this operation only, or cancel and request a new draft. A pending card has not run yet.
3. Check the result. Mail changes report processed, skipped and failed counts. Provider acceptance does not guarantee delivery. For a partial submission, check how many recipients were accepted. If the outcome is unknown, inspect Sent, the source folder or Trash before retrying.

<a id="在设置里配置来信事件"></a>

## Set up incoming mail events

1. Open **Bot settings → Tasks → Event tasks → Create event task**. Choose **Email**, a mailbox and a folder.
2. Under **Filter email**, set sender, subject or body conditions. Use **Preview matches** to check recent mail.
3. Describe the task, including any forwarding recipient. Check the model and permissions under **Run settings**, then **Save and enable**.

![Mailbox and folder in an email event task](assets/email/event-form.png)

<a id="查看连接状态"></a>

## Check connection status

In **Connect apps → Email**, check the account’s connection, listening or polling status and last sync. Use **Manage → Account actions → Reconnect email** if authorization expires.
