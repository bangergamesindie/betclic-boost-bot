/**
 * Test Telegram
 * --------------
 * Envoie un faux boost à ta conversation Telegram pour vérifier que
 * TELEGRAM_TOKEN et TELEGRAM_CHAT_ID sont corrects et que le format du
 * message (cotes + gain + Kelly) s'affiche bien.
 *
 * Lancement (PowerShell) :
 *   $env:TELEGRAM_TOKEN="..."; $env:TELEGRAM_CHAT_ID="2005582415"; npx tsx test-telegram.ts
 */

import { buildMessage, sendTelegram, type Boost } from "./betclic-boost-bot-playwright";

const fakeBoost: Boost = {
  id: "test123",
  event: "UBB - ASM Clermont",
  selection: "L. Bielle-Biarrey marqueur d'essai",
  oldOdds: 1.6,
  newOdds: 2.2,
  url: "https://www.betclic.fr/",
};

async function main() {
  if (!process.env.TELEGRAM_TOKEN || !process.env.TELEGRAM_CHAT_ID) {
    console.error(
      "❌ TELEGRAM_TOKEN et TELEGRAM_CHAT_ID doivent être définis.\n" +
        'Exemple : $env:TELEGRAM_TOKEN="..."; $env:TELEGRAM_CHAT_ID="2005582415"; npx tsx test-telegram.ts',
    );
    process.exit(1);
  }

  const text = buildMessage(fakeBoost);
  console.log("Message envoyé :\n");
  console.log(text);
  console.log("\nEnvoi en cours...");

  await sendTelegram(text);
  console.log("✅ Envoyé. Vérifie ta conversation Telegram.");
}

main();
