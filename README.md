# Phone Interpreter

A voice AI agent for people who have to make a phone call in a language they don't speak.

You tell it what you need in your own language. The agent phones the business for you, handles that conversation in the business's language, checks back with you when a decision is yours to make, and tells you the outcome in your language. The example it is built around: a traveller who speaks English books a restaurant in Taipei that only takes reservations by phone, in Mandarin.

There are two ways to reach the agent as a customer:

- a phone number, from any ordinary phone;
- a web page with a call button, which goes over the internet, so someone abroad pays no international call charges.

The outbound call to the business is placed from the cloud, not from the user's own phone plan.

The web page also lets a visitor sit on the other side: they play the restaurant. A simulated customer asks the agent for a booking, the agent rings the visitor's page, and the visitor picks up and answers however they like. No phone call exists until they press Answer.

Built for the Twilio Voice AI Hackathon (Track 1) on [Twilio ConversationRelay](https://www.twilio.com/docs/voice/conversationrelay).

## How it works

```
caller (any language) ──── call 1 ──┐
                                    ├─ Twilio ConversationRelay ── text ──> this server ── Claude
business (their language) ─ call 2 ──┘
```

The two people never hear each other. Each is on their own call with the agent, and one model conversation hears both lines and decides what to say to whom. Its output is a small line protocol (`@caller …`, `@business …`, `@do dial …`) that is parsed as it streams, so speech starts before the sentence is finished.

- `src/core/` the conversation engine. No Twilio in here, so it can run as text.
- `src/twilio/` the server Twilio talks to: webhooks, the ConversationRelay WebSocket, the outbound call, the web call token, and the demo business lines.
- `src/sim/` runs whole calls without any telephony (see below).
- `public/index.html` the web page: the call button, a live transcript of both lines with translations, and the written result.

### Taking turns on a phone line

Most of the work is in deciding when to speak, and in keeping the model's picture of the call true.

- A person's turn ends after a pause, not at the end of a sentence. The pause is longer when the words stop mid-thought ("and then...").
- The reply is prepared half a second into that pause and held back. If the person stays quiet it is spoken at once; if they go on, it is thrown away and never heard.
- Speech is held until Twilio has closed the sentence it answers. Sent earlier, it is cut off as if the person were still talking.
- When someone talks over the agent, the model's own record of what it said is cut down to what was actually heard. A line nobody heard is removed, and what the person said before and after it is given to the model as one sentence.
- A reply cut off within its first word by a noise is simply said again.
- Phone numbers are checked digit for digit against what the caller gave.

## Limits it keeps

- It can only phone places in a fixed directory (`src/core/directory.ts`). Each entry says which language the business speaks and what the agent must know before it dials. The businesses in this demo are fictional.
- It always tells the business that it is an AI assistant calling on someone's behalf.
- It accepts only what the caller already agreed to, and asks the caller about anything else.
- It never pays or handles card details, does not make emergency calls, and stops if a business asks not to be called.
- Calls are capped per session and per day (`src/twilio/limits.ts`).

## Run the simulators

Needs Node 20+ and an Anthropic API key. Neither simulator uses Twilio.

```bash
npm install
cp .env.example .env   # then set ANTHROPIC_API_KEY
```

A whole job as text, with a simulated caller and business:

```bash
npm run sim -- scenarios/dinner-en.md    # English speaker books a Mandarin-speaking restaurant
npm run sim                              # Mandarin speaker books a dental cleaning at an English-speaking clinic
npm run sim -- scenarios/checkup-es.md   # Spanish speaker, same clinic
npm run sim -- --interactive             # you type the caller's side
```

Calls with timing: the real line handling and session code run against a stand-in for Twilio that plays speech in real time, queues it, cuts it off when someone talks over it, drops words and adds noise. People are played by the model. Each call is checked by stopwatch (silences, talking over someone) and read by a reviewer model.

```bash
npm run calls -- --list                  # the scenarios
npm run calls                            # all of them at once; takes as long as real calls would
npm run calls -- noise-at-start caller-barges-in
```

The record of every call is written to `sim-reports/latest.md`. Results vary from run to run.

During real calls the gaps between a person's words are written to `logs/pauses.jsonl` (lengths only, no words). `npm run pauses` turns them into a table of what each choice of wait would have cost.

## Tests

```bash
npm test
```

## Run with real calls

1. Upgrade the Twilio account, accept the AI/ML addendum under Voice settings, and buy a number for the agent and one for the demo restaurant.
2. For the web page: create an API key and a TwiML App.
3. Fill in the Twilio values in `.env`, with `PUBLIC_BASE_URL` set to a public https address for this server. Set `ACCESS_CODE` so that only people you give the code to can place calls from the page.
4. `npm run setup` points both numbers and the TwiML App at `PUBLIC_BASE_URL`. Run it again whenever that address changes.
5. `npm start`, then call the agent number or open `{PUBLIC_BASE_URL}/`.

The demo restaurant's number is answered by an AI front desk. Only the agent's own number may ring it.

A visitor playing the restaurant can also answer on their own phone. The number has to be proved first: a code is texted to it (Twilio Verify, set up by `npm run setup`), and the agent rings only a number whose code came back from the same page. Only US and Taiwan mobiles are accepted, texts are capped per address, per number and per day, a phone is rung at most three times an hour, and numbers are held in memory only and never logged.

### Settings worth knowing

| Setting | What it does |
|---|---|
| `ANTHROPIC_MODEL` | `claude-sonnet-5-5` by default. `claude-haiku-5-5` is much cheaper and follows the call rules less reliably. |
| `MAX_SESSION_MINUTES`, `MAX_DAILY_MINUTES`, `MAX_CALLS_PER_SOURCE_PER_HOUR` | Caps on what the demo can spend. |
| `RECORD_CALLS` | Keeps the audio of every call in the Twilio console, for testing. Off by default. |
| `TURN_EARLY_MS`, `TURN_UNFINISHED_PAUSE_MS`, `SPEAK_HOLD_MS` | The waits described under "Taking turns". |
| `HUMAN_INTERRUPT_SENSITIVITY` | `medium` or `low` makes it harder for a noise to cut the agent off. |

## Built with AI assistance

This project is developed with Claude Code. The entrant directs the work, tests the calls and is responsible for the submission.

## License

MIT
