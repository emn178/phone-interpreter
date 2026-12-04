import type { DirectoryEntry } from "./leg.ts";

/**
 * The places the agent is allowed to phone. Keeping this a fixed list means a
 * caller cannot make the agent ring arbitrary numbers. Both businesses are
 * fictional and exist only for this demo.
 */
export function directory(
  numbers: { restaurant?: string; clinic?: string } = {
    restaurant: process.env.TWILIO_RESTAURANT_NUMBER,
    clinic: process.env.TWILIO_CLINIC_NUMBER,
  },
): DirectoryEntry[] {
  return [
    {
      id: "moon_rabbit",
      name: "Moon Rabbit Kitchen (月兔小館)",
      description: "A small Taiwanese restaurant in Taipei. Takes reservations by phone only. The staff speak Mandarin.",
      language: "zh-TW",
      collect: ["the name for the reservation", "the day and time", "how many people", "a phone number the restaurant can reach them on"],
      number: numbers.restaurant ?? "",
    },
    {
      id: "paper_crane_clinic",
      name: "Paper Crane Family Clinic",
      description: "Check-ups, dental cleanings, vaccinations and follow-up visits in the United States. The front desk speaks English.",
      language: "en-US",
      collect: ["the patient's full name", "what kind of visit they want", "which days and times work for them"],
      number: numbers.clinic ?? "",
    },
  ].filter((e) => e.number);
}
