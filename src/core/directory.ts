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
  /** The language the demo restaurant answers in. The visitor to the web page can pick it. */
  restaurantLanguage = "zh-TW",
): DirectoryEntry[] {
  const mandarin = restaurantLanguage.toLowerCase().startsWith("zh");
  return [
    {
      id: "sunshine_kitchen",
      name: "Sunshine Kitchen (陽光餐廳)",
      description: mandarin
        ? "A small Taiwanese restaurant in Taipei. Takes reservations by phone only. The staff speak Mandarin."
        : "A small Taiwanese restaurant. Takes reservations by phone only.",
      language: restaurantLanguage,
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

const RESTAURANT_NEEDS = ["the name for the reservation", "the day and time", "how many people", "a phone number the restaurant can reach them on"];

/**
 * The directory for the "play the restaurant" demo: one place, whose phone is answered
 * by the visitor to the web page in the language they picked.
 */
export function hostedDirectory(language: string): DirectoryEntry[] {
  return [
    {
      id: "lantern_house",
      name: "Lantern House",
      description: "A restaurant that takes reservations by phone. A person answers.",
      language,
      collect: RESTAURANT_NEEDS,
      number: "web",
    },
  ];
}
