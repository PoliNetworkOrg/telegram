# telegram

Our new telegram bot.

## Quick start

1. run Redis instance locally with docker:

   ```sh
   docker run -p 6379:6379 --name pn-tg-redis -d redis
   ```

2. install dependencies

   ```sh
   pnpm install
   ```

3. run
   ```sh
   pnpm run dev
   ```

### Maybe useful references
- [How to send private messages](https://github.com/PoliNetworkOrg/PoliNetworkBot_CSharp/blob/03c7434f06323ffdec301cb105d1d3b2c1ed4a95/PoliNetworkBot_CSharp/Code/Utils/SendMessage.cs#L90)

## Campaign spam protection

The campaign guard detects the short recruitment and fraud campaigns currently sent across the network. It uses
normalized message signatures, a campaign lexicon, text disguises, suspicious edits, automatic replies, Telegram
mentions and links, contact-card names, inline-bot metadata, URL domains, recent joins, and repetition across distinct
authors and chats. It never bans on language,
an undocumented Telegram user-ID cutoff, a phone prefix, or profile metadata alone.

Protection and the first-post join gate are always active; no feature-specific environment variables are needed.
The guard replaces the broad non-Latin rule. It mutes uncertain matches for moderator review and starts BanAll for
confirmed campaigns. Thresholds are defined in `src/middlewares/campaign-spam/runtime-config.ts`.

The guard learns a signature after either three distinct authors send it in two chats within ten minutes, or four
distinct authors send it in two chats within four hours. The
slow tier keeps one-chat repetition below BanAll to avoid treating a copied local notice as a network campaign. A
learned signature alone never bans: whoever sends the same text later is quarantined with high suspicion. Redis
retains hashed signatures, handles, URL domains, contact phone numbers, display-name fingerprints, and campaign user
IDs for 30 days. Raw message retention does not change.

High-precision lures such as `收米`, `日入`, `上车吃肉`, `洗资`, `聘群演`, `注册送`, and `两分钟一单` can quarantine a
Han-script message without requiring an `@mention`. Broad terms such as `米`, `学籍`, or `群演` do not match alone.
`src/middlewares/campaign-spam/lexicon.ts` groups the known slang by topic (money mules, paid group members, cheap
iPhones, gambling, and so on) and includes the homophones that spammers use to dodge filters, such as `进裙` for `进群`.
A strong phrase is enough on its own, even for an established member, so it must have no ordinary use. Weak ones, which
students also write, count only next to another topic and a promise of earnings. Before adding a strong phrase, look for
ordinary words that contain the same characters (`清洗资料` contains `洗资`) and add them to the negative tests. The
matched topics are what moderators read under "What it says", so give every new topic a plain description in
`review-card.ts`.

These signals work in any language:

- Disguises: messages that are only an amount with letters for zeros (`9Ooo+`), and words hidden with invisible or
  lookalike characters. Words spelled with custom emoji, and a few words that mix Latin and Cyrillic letters, need a new
  or otherwise suspicious sender.
- Edits: a message replaced by an advertisement after posting. The guard compares the edit with the stored original;
  fixing a typo or adding a link to the same text does not match.
- Automatic replies: a new member who answers people at least twice with 20 or more characters within three seconds.
- Display names that are advertisements, on a first post or within a day of joining.

Contact cards are inspected through their display name and phone number, but the phone is HMAC-protected before any
evidence is stored.

Examples:

- Match and quarantine: `来收米 日入9K`, `上车吃肉🧧`, or a contact named `PG电子来注册送28U`.
- Match on a first post: Han text containing an `@mention`, `t.me` link, or inline button.
- Match and BanAll: the same normalized campaign signature from 4 authors in 2 chats over 4 hours.
- Do not match: `大家好，我是交换生，请问今天的课程在哪个教室？`.
- Do not match: an established member sharing a contact named `王小明`.
- Do not match: `有没有兼职推荐？想周末打工`, `验证码是六位数`, or `有人收米兰理工的教材吗`.

Reputation is learned from confirmed campaigns and moderator decisions. The join gate also checks each applicant's
existing BanAll and UnbanAll audit history, so previously banned targets work immediately.

Quarantined messages create an action-required review with `Confirm BanAll` and `Release` buttons. The guard forwards
the message to that topic before deleting it, then replies to it with a card that explains, without detector jargon,
who wrote it and where, what it says, what it said before an edit, and why it was flagged. For text in a non-Latin
script, `Translate` opens Google Translate; the text leaves Telegram only when someone reading the topic presses it. The
decision and its author are added to the card. If the mute or the card fails after the message was deleted, the
forwarded copy stays in the topic without a card.

The card shows a suspicion level, defined in `src/middlewares/campaign-spam/suspicion.ts`, that also decides the mute:

| Level | When | First mute | Repeated while undecided |
| --- | --- | --- | --- |
| High | A match with confirmed spam, the same text from several accounts, two strong signals, or one from a new member | 6 hours | 2 days |
| Medium | One strong signal from an established member, or only weak ones | 15 minutes | 2 hours |
| Low | Joins only: the display name matches fewer than three confirmed campaign accounts | None: text-only, every message checked | - |

A repeated offence in the same chat sends a new card, with the attempt count, that replaces the previous one. Messages
sent before the last mute was in force belong to the same attempt: they are deleted and forwarded to the action-required
topic without a card, unless they raise the level, cannot be deleted or forwarded, or follow a card that could not be
delivered. The level of an undecided review can rise but never drops. If the new card cannot be delivered, the previous
one, if any, stays valid and the review still keeps the new level and attempt count. Joins above Low stay read-only
until a moderator decides. If a Low account sends a suspicious message, it rises to the level of that message: the mute
replaces the text-only restriction, which does not come back when the mute ends or when the account leaves and joins
again. Joining again, even under another name, never loosens the hold of an undecided review. If the card about its
messages could not be delivered, a Low account that joins again gets a card at the level of those messages, and stays
read-only until a moderator decides.

The guard runs one operation per account at a time, across all chats, and the next one waits for it for a few seconds. A
message already found suspicious is deleted even if its operation fails. A message written before a moderator released
the account, or waiting for the account while it was confirmed, is deleted without a new mute or review card. The bot
forwards those messages to the action-required topic, or posts their text and hidden links there if forwarding fails,
and asks for a deletion by hand if it cannot delete them. A join request that waited while the account was confirmed is
declined. `Confirm BanAll` and `Release` ask the moderator to try again when the account is busy.

Telegram keeps one restriction per member, so the guard replaces the one in force, whoever set it, only with a stricter
or longer one. A mute already in force stays when it ends later than the mute of the level, and instead of the text-only
limit of a Low account. When a limit that still lets the account write something ends later, the mute lasts until then, or
has no end if the limit is permanent. Only the guard's own text-only holds do not extend it. The guard recognizes them by
the stored state of the account, the exact permissions, and an end no later than the hold could have; any other limit
counts as set by a person. It lifts only a hold it recognizes as its own. If it cannot read the restriction in force, it
changes nothing: a suspicious message is still deleted, and its copy stays in the topic without a card. `Release`,
`/unmute` and a change made in Telegram by an administrator always apply, also to a limit that the mute replaced.

Confirming trains the signature, account, and display-name reputation. A signature is learned only from a campaign-shaped
message with at least six Han characters: signatures ignore the value of numbers, so learning `每天100` would also mute
whoever writes `每天5`. Releasing removes learned reputation and restores permissions.
Unrelated BanAll, unban, and unmute actions do not alter campaign reputation. Retained evidence includes hashes for
button URLs and domains, mention targets, and inline-bot usernames. Telemetry records the classifier version, actual
join outcomes, first-post catches, and campaign review feedback.

Persisted identifiers use versioned HMAC-SHA-256 fingerprints keyed by the existing bot token. Rotating the bot token
starts a fresh learned-reputation fingerprint space; BanAll audit history still applies. Review callback state is authenticated and encrypted before the menu adapter stores it.

The bot needs `can_invite_users` and `can_restrict_members` in every managed
group. Ordinary requested and direct joins keep the permissions of the group. For up to
seven days the bot remembers that they have not written yet, so waiting beyond the freshness window does not bypass the
stricter check on the first message. That message ends the check, and lifts only the text-only hold that older versions
gave to every new member. The gate declines exact campaign user IDs and exact
display-name fingerprints repeated by three confirmed campaign accounts. A no-username profile containing several
campaign markers stays read-only for moderator review; a partial exact match may write text only, as long as it sends nothing suspicious. One benign post and
the ordinary timeout cannot clear either review hold. Names that many people share, such as `A`, `gg`, or a single first name, never
count as a match. Review permissions, callback data, pending state, and replay protection share a
bounded 365-day lifecycle. If the review item cannot be delivered and no earlier one is undecided, the hold is
undone, putting back what it replaced, and the account follows the ordinary first-post path. Profile metadata alone never triggers an automatic decline.

Console logs use the `[CampaignSpam]` prefix through the existing Pino logger. They report startup, suspicious and
first-post classifications with reasons and cross-chat counts, join decisions and restrictions, passed first-post checks,
review delivery, local bans, network BanAll starts, moderator decisions, and dependency failures. Identifiers let
operators correlate actions without logging raw message text, contact details, or the fingerprint secret.

## Automatic mutes

Telegram keeps one restriction per member, so a new one replaces the last. The mutes the bot applies on its own (missing
username, links that are not allowed, similar messages in several chats, campaign spam) keep the restriction already in
force, whoever set it, when it is stricter or lasts longer. They all go through `muteAutomatically` in
`src/modules/moderation/restriction.ts`, in the same per-member queue as every other change:

- A mute that ends later stays, and so does one without an end date. One that ends sooner, or has ended, is replaced.
- A limit that still lets the account send something stays when it ends later than the new mute, except for a campaign
  review: that always mutes the account, until the limit would have ended, or with no end if the limit is permanent.
- A ban or a kick stays. A restriction outlives leaving the group, so it also counts for accounts that left.
- What the group denies to everyone is not a limit on the account. The bot reads the group's permissions only for an
  account that lacks some of them and has others. If the group is closed to everyone, the bot still counts the account's
  own limits. If group permissions cannot be read, ordinary automatic mutes keep a longer partial limit and campaign
  quarantines use their usual duration.
- When the restriction cannot be read, the bot changes nothing and logs it.

This check covers sending permissions. Automatic mutes can replace limits on link previews, reactions, invites and pins.

The message is deleted in any case. When the mute is not needed, the log says what stays and until when, no notice
promises a different end, and no mute is added to the audit log. `/mute`, `/tmute`, `/unmute`, the buttons of the cards,
and changes made in Telegram always replace the restriction in force, also with a shorter one.

## Moderation from the dashboard

The cards that wait for a moderator (user reports, campaign spam reviews, messages sent with a grant) are also shown in
the admin dashboard, which can press the same buttons. `src/modules/moderation-items` keeps a record of each card,
sealed in Redis, and sends its whole state to the backend's `tg.moderation.sync` whenever it changes. Updates wait in a
queue that survives a restart, so a backend that is down, or does not know the procedure yet, only delays them.

A button pressed in the dashboard arrives on the WebSocket as `pressModerationButton` and runs the button's own
callback, as the moderator's Telegram account and in the same per-user queue as presses in Telegram: permissions,
replies on the card and audit records are the same. Cards posted before this module existed work only in Telegram.

Going back to a version without this module leaves the cards working in Telegram, but the dashboard does not learn what
is decided meanwhile: after upgrading again those cards can look open there until they expire. Pressing their buttons is
safe, because an action already taken is not repeated.

To add a button to one of these menus, give it an `id`, return an `outcome` when it takes effect, and add both to the
backend's `src/moderation/contract.ts` first.

## Association promotions

At the scheduled time the backend asks the bot to post an approved promotion with the `postPromotion` socket command, one
per group. The bot posts it as plain text, or as a photo with a caption, and answers `sent`, `refused` (certainly not
posted) or `unknown` (perhaps posted). The code is in `src/modules/post-promotion.ts`.

A missing message is better than a double one: only a 429 is tried again, and each `sendId` is recorded in Redis for 7
days before sending, so a repeated command gets the first one's answer, or `unknown` if that answer isn't there yet or
could not be saved. If the `sendId` cannot be recorded, the bot sends nothing and answers `rate_limited`, retryable: the
contract has no reason of its own for a passing problem of the bot. If Redis goes away later, the message is still sent.
Posters are downloaded only from the backend's storage (`AZURE_BLOB_STORAGE_ACCOUNT`, `AZURE_BLOB_STORAGE_CONTAINER`).

## IdP authorization

The bot uses `@polinetwork/auth-kit` to obtain a cached `client_credentials` token with
`private_key_jwt`. Register a separate `telegram-bot` client in the IdP and link it to the backend
resource. Its scopes are `backend:tg:read`, `backend:tg:ingest`, `backend:tg:groups:sync`,
`backend:tg:audit`, `backend:tg:act-as` and `backend:tg:events`. The IdP stores its public JWKS;
inject the private JWK from the bot's Key Vault as `OAUTH_BOT_PRIVATE_JWK` (JSON with `kid`, `alg`
and private key material). Never put the key in the repository or logs.

`IDP_PUBLIC_URL`, `OAUTH_BACKEND_RESOURCE_URI`, `OAUTH_BOT_CLIENT_ID` and
`OAUTH_BOT_PRIVATE_JWK` are required; startup fails without them. The bot never calls the backend
anonymously. `IDP_INTERNAL_URL` optionally routes token requests inside the cluster; assertion
audiences retain the public token URL. `BACKEND_URL` continues to be a host and port, without a URL
scheme, matching the existing backend transport.

Each human update gets an isolated actor client (`ctx.backend`, `X-PN-Actor: telegram:<id>`).
Service-only operations, including buffered message/user ingestion, group synchronization,
ban-all execution and audit writes, use `serviceBackend`. Commands running inside grammY
conversations reconstruct the actor client from their sender because conversation state cannot
persist a tRPC client. A batch belongs to one client and cannot mix actors. Backend calls have a
10-second transport timeout; a `401` invalidates the token and retries once. Other errors never
fall back to anonymous transport. The socket authenticates with `auth.token`; a server expiry
disconnect triggers reconnect, and rejected handshakes invalidate the token with retry backoff.

Commands, callback menus and target checks act on the IdP permissions resolved through
`tg.access.resolve` (RFC v3 §10.2). An unavailable actor check denies actions; native chat
administrators (Telegram status `administrator` or `creator`) retain the documented chat-local
shortcut, which replaces the removed `tg_group_admins` table. Immunity (`tg:immune`) applies to every
ban-all entry point at enqueue; jobs already accepted continue without permission rechecks.
`/getroles` lists the IdP permissions. Roles are managed in the IdP, so the bot no longer has
`/addrole`, `/delrole` or `/link`.

Moderation audit records use `tg.auditLog.record` and a Redis outbox with stable idempotency keys,
actor IDs and the basis (`idp_permission`, `telegram_chat_admin`, `automatic`, `telegram_ui`).
Automatic actions have no human actor; the backend flags `idp_permission` records that the
snapshot does not back for review.
Redis hashes and a due-time sorted set are changed atomically. Backend outages retry with capped
exponential backoff; permanent input errors move to `audit-outbox:dead` for inspection. Enable
Redis AOF, use persistent storage and a non-evicting policy for the audit data. Shutdown keeps
Redis alive until the runner, buffered storage and module workers stop. If Redis cannot store a
record, the bot attempts direct delivery; if both systems fail the full record is logged as lost.
This fallback is best effort: durability requires functioning persistent Redis, and a crash
between a Telegram action and its outbox write can still lose that action's audit record. Ban-all
flow creation persists audit recovery data atomically with the job. Audit delivery starts only
after a confirmed insertion; caller retries and the resumed orchestrator deliver the same key,
so a crash in between is recovered without duplicate history. Older jobs without this recovery
data keep their original behavior.

Grant socket messages name their author with the `{ sub, telegramId, displayName }` actor. A
dashboard user without a linked Telegram account can therefore be shown by display name in the
grants topic.

Validate token acquisition, service-only ingestion, actor isolation, socket expiry/reconnect and
audit retry/deduplication in a test environment. Unit tests do not verify real IdP, Telegram or Key
Vault connectivity. Keep Redis persistence so pending audits survive a rollback/restart. Bot images
from before this cleanup still call the backend anonymously, which the backend refuses since
v4.0.1 (it no longer has `LEGACY_ANONYMOUS`), so they cannot be rolled back to.
