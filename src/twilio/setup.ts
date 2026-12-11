/**
 * Points the Twilio account at this server. Run again whenever PUBLIC_BASE_URL changes:
 *
 *   npm run setup
 *
 * - sets the voice webhook of the agent number and of each demo business number
 * - creates (or updates) the TwiML App used by the web page
 * - creates an API key for web calling if .env has none, and writes it to .env
 * - creates the Verify service that texts a code to a visitor's phone, if .env has none
 */
import "dotenv/config";
import { readFileSync, writeFileSync } from "node:fs";
import twilio from "twilio";

const need = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set (see .env.example)`);
  return v;
};
const base = need("PUBLIC_BASE_URL").replace(/\/$/, "");
const client = twilio(need("TWILIO_ACCOUNT_SID"), need("TWILIO_AUTH_TOKEN"));
const APP_NAME = "phone-interpreter web";

function saveEnv(values: Record<string, string>) {
  let text = readFileSync(".env", "utf8");
  for (const [key, value] of Object.entries(values)) {
    const line = new RegExp(`^${key}=.*$`, "m");
    if (line.test(text)) text = text.replace(line, `${key}=${value}`);
    else text += `\n${key}=${value}\n`;
  }
  writeFileSync(".env", text);
}

async function pointNumber(number: string | undefined, path: string) {
  if (!number) return;
  const [found] = await client.incomingPhoneNumbers.list({ phoneNumber: number });
  if (!found) return console.log(`${number}: not on this account, skipped (a phone you answer yourself needs no webhook)`);
  await client.incomingPhoneNumbers(found.sid).update({ voiceUrl: `${base}${path}`, voiceMethod: "POST" });
  console.log(`${number} -> ${path}`);
}

await pointNumber(process.env.TWILIO_INTERPRETER_NUMBER, "/twiml/inbound");
await pointNumber(process.env.TWILIO_RESTAURANT_NUMBER, "/twiml/demo/sunshine_kitchen");
await pointNumber(process.env.TWILIO_CLINIC_NUMBER, "/twiml/demo/paper_crane_clinic");

const apps = await client.applications.list({ friendlyName: APP_NAME });
const app = apps[0]
  ? await client.applications(apps[0].sid).update({ voiceUrl: `${base}/twiml/inbound`, voiceMethod: "POST" })
  : await client.applications.create({ friendlyName: APP_NAME, voiceUrl: `${base}/twiml/inbound`, voiceMethod: "POST" });
saveEnv({ TWILIO_TWIML_APP_SID: app.sid });
console.log(`TwiML App ${apps[0] ? "updated" : "created"}`);

if (!process.env.TWILIO_API_KEY_SID || !process.env.TWILIO_API_KEY_SECRET) {
  const key = await client.newKeys.create({ friendlyName: APP_NAME });
  saveEnv({ TWILIO_API_KEY_SID: key.sid, TWILIO_API_KEY_SECRET: key.secret });
  console.log("API key created and written to .env");
}

// Lets a visitor play the restaurant on their own phone: the code that proves the number is theirs.
if (!process.env.TWILIO_VERIFY_SERVICE_SID) {
  const service = await client.verify.v2.services.create({ friendlyName: "Phone Interpreter demo", codeLength: 6, doNotShareWarningEnabled: true });
  saveEnv({ TWILIO_VERIFY_SERVICE_SID: service.sid });
  console.log("Verify service created and written to .env");
}
