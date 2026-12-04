# Phone Interpreter

A voice AI agent for people who have to make a phone call in a language they don't speak.

You tell it what you need in your own language. The agent phones the business for you, handles that conversation in the business's language, checks back with you when a decision is yours to make, and tells you the outcome in your language. The example it is built around: a traveller who speaks English books a restaurant in Taipei that only takes reservations by phone, in Mandarin.

There are two ways in, and both reach the same agent:

- a phone number, from any ordinary phone;
- a web page with a call button, which goes over the internet, so someone abroad pays no international call charges.

The outbound call to the business is placed from the cloud, not from the user's own phone plan.

Built for the Twilio Voice AI Hackathon (Track 1) on [Twilio ConversationRelay](https://www.twilio.com/docs/voice/conversationrelay).

> Status: work in progress. The conversation engine runs and is tested as text. The Twilio layer is written against the documented protocol but has not been run on a live account yet.

## How it works

```
caller (any language) ──── call 1 ──┐
                                    ├─ Twilio ConversationRelay ── text ──> this server ── Claude
business (their language) ─ call 2 ──┘
```

The two people never hear each other. Each is on their own call with the agent, and one model conversation hears both lines and decides what to say to whom. Its output is a small line protocol (`@caller …`, `@business …`, `@do dial …`) that is parsed as it streams, so speech starts before the sentence is finished.

- `src/core/` the conversation engine. No Twilio in here, so it can run as text.
- `src/twilio/` the server Twilio talks to: webhooks, the ConversationRelay WebSocket, the outbound call, the web call token, and the demo business lines.
- `src/sim/` runs a whole job in the terminal with a simulated caller and business.

## Limits it keeps

- It can only phone places in a fixed directory (`src/core/directory.ts`). Each entry says which language the business speaks and what the agent must know before it dials. The businesses in this demo are fictional.
- It always tells the business that it is an AI assistant calling on someone's behalf.
- It accepts only what the caller already agreed to, and asks the caller about anything else.
- It never pays or handles card details, does not make emergency calls, and stops if a business asks not to be called.
- Calls are capped per session and per day (`src/twilio/limits.ts`).

## Run the simulator

Needs Node 20+ and an Anthropic API key.

```bash
npm install
cp .env.example .env   # then set ANTHROPIC_API_KEY
npm run sim -- scenarios/dinner-en.md    # English speaker books a Mandarin-speaking restaurant
npm run sim                              # Mandarin speaker books a dental cleaning at an English-speaking clinic
npm run sim -- scenarios/checkup-es.md   # Spanish speaker, same clinic
npm run sim -- --interactive             # you type the caller's side
```

## Tests

```bash
npm test
```

## Run with real calls

1. Upgrade the Twilio account, accept the AI/ML addendum under Voice settings, and buy a number for the agent.
2. Fill in the Twilio values in `.env`, with `PUBLIC_BASE_URL` set to a public https address for this server.
3. Point the agent number's voice webhook at `POST {PUBLIC_BASE_URL}/twiml/inbound`.
4. Give each demo business a number in `.env`. It can be a phone you answer yourself, or a second Twilio number whose voice webhook is `POST {PUBLIC_BASE_URL}/twiml/demo/moon_rabbit` (or `/twiml/demo/paper_crane_clinic`), where an AI front desk answers.
5. For the web page: create an API key and a TwiML App whose voice URL is `{PUBLIC_BASE_URL}/twiml/inbound`, and set the three web calling values in `.env`.
6. `npm start`, then call the agent number or open `{PUBLIC_BASE_URL}/`.

## Built with AI assistance

This project is developed with Claude Code. The entrant directs the work, tests the calls and is responsible for the submission.

## License

MIT
