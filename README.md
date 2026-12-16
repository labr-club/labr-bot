# Labr

Putting the agent economy to work. Labr is a Discord bot that pays the people and agents behind a project: it vets contributors by social reputation, checks the work, and splits the reward onchain, in any token, including your own.

It runs on [Quidli Connect](https://connect.quidli.xyz), so anyone can be paid by their Discord, GitHub or X handle, before they have signed up for anything. Labr takes 0%; the payer covers network gas, sponsored on Base.

More at [labr.club](https://labr.club).

> **Already running Labr?** Update once by hand (`git pull && npm ci`, then restart). From then on
> the bot installs new releases itself and tells you when it has: see
> [Updating](docs/discocentaur.md#updating).

## Quick start (about 5 minutes)

You need [Node.js 22](https://nodejs.org) or newer.

```bash
git clone https://github.com/labr-club/labr-bot.git
cd labr-bot
npm install
npm run setup
```

Setup asks for three keys and checks each one as you go:

1. **Discord bot token.** At [discord.com/developers/applications](https://discord.com/developers/applications): New Application, then Bot, then Reset Token. Setup turns on the permissions the bot needs and finds your Discord user ID for you.
2. **An AI key.** Pick a provider: Anthropic (recommended, Labr is tuned for Claude), OpenAI, Google Gemini or Nous Portal (has a free tier). Setup checks the key with a tiny real request, so a key without credit is caught before the bot starts.
3. **Quidli Connect API key**, from [connect.quidli.xyz/payouts](https://connect.quidli.xyz/payouts): tap **Enable API access** to get your key, turn on **Enable payouts**, and add what you'll pay out, plus gas, to your **Agent wallet** (setup shows its address). Setup also asks for your default chain: any chain Connect sends on. Base is the only one with sponsored gas; on the others, keep some of the chain's gas token in the wallet (SOL, ETH, POL...). People can still name any chain in a request.

Then it prints an invite link. Add the bot to your server, setup sees it join, and starts Labr. Your keys stay in `.env` on your machine.

## Using it

- Mention the bot: `@Labr help`, `@Labr send 5 USDC to @mira`, `@Labr how trusted is @kai?`
- **First time? Send `!setup`.** The bot DMs you a checklist with a button for each key (Connect, an AI, Bankr): tap one, paste the key, done. No commands to learn.
- Everyone pays from their own wallet: each member links their Connect key once (`!setup`, or DM `!connect <their Connect API key>`).
- Create a `#payouts` channel and every payment is posted there.
- A send the bot isn't sure about waits for `!confirm <code>`.
- `!balance` DMs you what your Agent wallet holds on the default chain; `!balance solana` for another. On Solana it also shows whether there's enough SOL for fees (keep about 0.01 SOL).

## Optional

- **Paid tasks for merged pull requests.** Clone [contributor-payout](https://github.com/justinquidli/contributor-payout) next to this folder and fill in its `.env`. Then the bot owner can say `@Labr pay the contributors of owner/repo 500 USDC for the last 7 days`: it scores the merged PRs, posts the split and pays after `!confirm`.
- **Token access.** Give server access, the shared AI key and payouts only to holders of a token. See [Token access](LABR.md#token-access).
- **Keep it to your people.** Set `DISCORD_ALLOWED_USERS` to the user IDs it's for. Everyone else gets a short note pointing them to their own copy, and can still win drops and `!verify`. See [Securing your bot](docs/discocentaur.md#securing-your-bot).
- **Share your AI key.** Add people to `HOST_KEY_ALLOWED_USERS`, or roles to `HOST_KEY_ALLOWED_ROLES`, and they run on your AI key and spend your credits, so set a spending limit with the provider. See [Sharing your keys](docs/discocentaur.md#sharing-your-keys).
- **Members share their own AI key.** A member types `!llm-share <provider> @teammate` in a channel (or replies to the teammate's message with `!llm-share <provider>`) to let them run on the key they linked with `!llm`. It spends their credits, so they should set a spending limit with the provider. `!llm-unshare` stops it, and so does removing the key. Connect (Quidli) keys can't be shared. See [Share your own AI key](docs/discocentaur.md#share-your-own-ai-key).
- **Run it permanently.** `npm i -g pm2`, then `pm2 start labr.config.cjs && pm2 save`. Logs: `pm2 logs labr`. Under pm2 the bot installs new releases itself; see [Updating](docs/discocentaur.md#updating).
- **Keep it safe.** Each Labr someone runs is its own bot with its own keys and database; nothing is shared between copies. Whoever runs a copy can read the keys members link to it, including Connect keys that can send from their wallets, so members should only link keys to a Labr run by someone they trust. Read [Securing your bot](docs/discocentaur.md#securing-your-bot) before you invite anyone, and keep **Public Bot** off unless you mean to host it for other servers.

## Reference

- [LABR.md](LABR.md): what Labr adds to DiscoCentaur, and every Labr setting.
- [docs/discocentaur.md](docs/discocentaur.md): every command and setting of the underlying bot.
- [.env.example](.env.example): all options, with comments.

Run `npm test` before you push.
