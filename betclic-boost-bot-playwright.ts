/**
 * Betclic Boost Bot (Playwright)
 * --------------------------------
 * Charge la page d'accueil Betclic, lit les cartes "Flash Boost" (a.boostedCard)
 * via leurs attributs data-qa, déduplique, et envoie une alerte Telegram.
 *
 * Install :
 *   npm i playwright
 *   npx playwright install chromium
 * Lancement :
 *   TELEGRAM_TOKEN=xxx TELEGRAM_CHAT_ID=yyy npx tsx betclic-boost-bot-playwright.ts
 *
 * Note anti-bot : Betclic utilise une protection (type DataDome). Si tu te fais
 * bloquer en headless, passe headless:false, ou ajoute playwright-extra + le
 * plugin stealth. Garde un intervalle raisonnable (pas de polling agressif).
 */

import { chromium, type Browser, type Page } from "playwright";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";

const CONFIG = {
  url: "https://www.betclic.fr/",
  // ~9min de base + jitter. Réglable via POLL_INTERVAL_MS (ex: 60000 pour tester).
  pollIntervalMs: process.env.POLL_INTERVAL_MS
    ? parseInt(process.env.POLL_INTERVAL_MS, 10)
    : 550_000,
  headless: true,
  telegramToken: process.env.TELEGRAM_TOKEN!,
  telegramChatId: process.env.TELEGRAM_CHAT_ID!,
  // Marge (vig) moyenne appliquée par Betclic, sert à dé-marger la cote normale
  // pour estimer la vraie probabilité. ~7% est une valeur typique (foot/tennis).
  // Réglable via BETCLIC_MARGIN (ex: 0.06 pour 6%).
  bookmakerMargin: process.env.BETCLIC_MARGIN
    ? parseFloat(process.env.BETCLIC_MARGIN)
    : 0.07,
};

export type Boost = {
  id: string; // ex: "m1026191719038976" (extrait du href)
  event: string; // ex: "UBB - ASM Clermont"
  selection: string; // ex: "L. Bielle-Biarrey marqueur d'essai"
  oldOdds: number | null;
  newOdds: number | null;
  url: string;
};

// "1,60" -> 1.6 ; "2,20" -> 2.2 ; null si illisible
function parseOdds(raw: string | null): number | null {
  if (!raw) return null;
  const n = parseFloat(raw.replace(",", ".").trim());
  return Number.isFinite(n) ? n : null;
}

// Lit toutes les cartes boostées présentes dans le DOM
async function extractBoosts(page: Page): Promise<Boost[]> {
  // Laisse le temps aux cartes de se rendre (sans planter s'il n'y en a pas)
  await page
    .waitForSelector("a.boostedCard", { timeout: 8_000 })
    .catch(() => {});

  const raw = await page.$$eval("a.boostedCard", (cards) =>
    cards.map((card) => {
      const txt = (sel: string) =>
        card.querySelector(sel)?.textContent?.trim() ?? null;
      const href = card.getAttribute("href") ?? "";
      const idMatch = href.match(/m(\d+)\b/);
      const home = txt('[data-qa="boosted-odds-home-contestant-name"]');
      const away = txt('[data-qa="boosted-odds-away-contestant-name"]');
      // Pour les paris "outright" (vainqueur de tournoi), il n'y a pas
      // home/away mais souvent un nom de compétition/événement.
      const competition =
        txt('[data-qa="boosted-odds-competition-name"]') ??
        txt('[data-qa="boosted-odds-event-name"]') ??
        txt('[data-qa="boosted-odds-market-name"]');
      return {
        id: idMatch ? `m${idMatch[1]}` : href,
        home,
        away,
        competition,
        selection: txt('[data-qa="boosted-odds-selection-name"]'),
        oldOddsRaw: txt('[data-qa="boosted-odds-previous-odds"]'),
        newOddsRaw: txt('[data-qa="boosted-odds-new-odds"]'),
        href,
      };
    }),
  );

  return raw.map((r) => ({
    id: r.id,
    event:
      [r.home, r.away].filter(Boolean).join(" - ") ||
      r.competition ||
      r.selection ||
      "Événement inconnu",
    selection: r.selection ?? "",
    oldOdds: parseOdds(r.oldOddsRaw),
    newOdds: parseOdds(r.newOddsRaw),
    url: r.href.startsWith("http") ? r.href : `https://www.betclic.fr${r.href}`,
  }));
}

// --- Anti-doublon persistant sur disque (survit aux redémarrages) ---
const SEEN_FILE = join(__dirname, "seen.json");

function loadSeen(): Set<string> {
  try {
    const data = JSON.parse(readFileSync(SEEN_FILE, "utf-8"));
    return new Set(Array.isArray(data) ? data : []);
  } catch {
    return new Set(); // fichier absent ou illisible au premier lancement
  }
}

const seen = loadSeen();

function saveSeen(): void {
  try {
    writeFileSync(SEEN_FILE, JSON.stringify([...seen]));
  } catch (e) {
    console.error("[seen] échec sauvegarde:", e);
  }
}

function isNew(b: Boost): boolean {
  const key = `${b.id}:${b.newOdds}`;
  if (seen.has(key)) return false;
  seen.add(key);
  saveSeen();
  return true;
}

// Construit le texte Markdown du message Telegram à partir d'un boost.
export function buildMessage(b: Boost): string {
  // Calcul du % de gain du boost (si on a les deux cotes)
  const boostPct =
    b.oldOdds != null && b.newOdds != null && b.oldOdds > 0
      ? Math.round(((b.newOdds - b.oldOdds) / b.oldOdds) * 100)
      : null;

  const lines = [`🚀 *Cote boostée Betclic*`, ``, `🏟️ *Match :* ${b.event}`];

  // Évite de répéter la même ligne pour un pari outright (match == sélection)
  if (b.selection && b.selection !== b.event) {
    lines.push(`🎯 *Type de pari :* ${b.selection}`);
  }

  if (b.oldOdds != null) {
    lines.push(`📉 *Cote normale :* ${b.oldOdds}`);
  }
  lines.push(`📈 *Cote boostée :* *${b.newOdds ?? "—"}*`);
  if (boostPct != null) {
    lines.push(`💰 *Gain du boost :* +${boostPct}%`);
  }

  // Critère de Kelly : la cote normale sert d'estimation de la vraie proba,
  // dé-margée de la vig moyenne de Betclic pour ne pas surévaluer la mise.
  // p = (1 / cote_normale) / (1 + marge)
  // f* = (p * cote_boostée - 1) / (cote_boostée - 1)
  if (b.oldOdds != null && b.newOdds != null && b.oldOdds > 1 && b.newOdds > 1) {
    const p = 1 / b.oldOdds / (1 + CONFIG.bookmakerMargin);
    const kelly = (p * b.newOdds - 1) / (b.newOdds - 1);
    if (kelly > 0) {
      const fullPct = (kelly * 100).toFixed(1);
      const halfPct = (kelly * 50).toFixed(1); // demi-Kelly (plus prudent)
      lines.push(
        `📊 *Kelly :* ${fullPct}% de bankroll (½ Kelly : ${halfPct}%)`,
      );
    } else {
      lines.push(`📊 *Kelly :* pas de value (à éviter)`);
    }
  }

  lines.push(``, b.url);

  return lines.join("\n");
}

// Envoie un message Markdown à la conversation/canal Telegram configuré.
export async function sendTelegram(text: string): Promise<void> {
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${CONFIG.telegramToken}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: CONFIG.telegramChatId,
          text,
          parse_mode: "Markdown",
        }),
      },
    );
    // fetch ne lève PAS sur un 400/404 : il faut inspecter la réponse.
    if (!res.ok) {
      const body = await res.text();
      console.error(`[notify] échec Telegram (HTTP ${res.status}): ${body}`);
    } else {
      console.log("[notify] ✅ message Telegram envoyé");
    }
  } catch (e) {
    console.error("[notify] échec Telegram (réseau):", e);
  }
}

async function notify(b: Boost): Promise<void> {
  if (!CONFIG.telegramToken || !CONFIG.telegramChatId) {
    console.log("[notify] (Telegram non configuré) ", b.event, b.newOdds);
    return;
  }
  await sendTelegram(buildMessage(b));
}

async function diagnose(page: Page): Promise<void> {
  try {
    const title = await page.title();
    const url = page.url();
    const bodyText = (await page.evaluate(() => document.body?.innerText ?? ""))
      .slice(0, 400)
      .replace(/\s+/g, " ");
    console.log(`[diag] title="${title}"`);
    console.log(`[diag] url=${url}`);
    console.log(`[diag] body(0..400)="${bodyText}"`);
    const blocked = /datadome|captcha|robot|verify you are human|access denied|blocked/i.test(
      title + " " + bodyText,
    );
    console.log(`[diag] blocage anti-bot probable: ${blocked ? "OUI 🔴" : "non détecté"}`);
    // Capture d'écran récupérable en artifact GitHub Actions
    await page.screenshot({ path: join(__dirname, "debug.png"), fullPage: true });
    console.log("[diag] capture écrite dans debug.png");
  } catch (e) {
    console.error("[diag] échec diagnostic:", e);
  }
}

async function tick(page: Page): Promise<void> {
  try {
    await page.goto(CONFIG.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const boosts = await extractBoosts(page);
    console.log(`[tick] ${boosts.length} carte(s) boostée(s) trouvée(s)`);
    if (boosts.length === 0) await diagnose(page);
    for (const b of boosts) {
      if (isNew(b)) {
        await notify(b);
        console.log(`[alerte] ${b.event} — ${b.selection} @ ${b.newOdds}`);
      }
    }
  } catch (err) {
    console.error("[tick] erreur:", err);
  }
}

async function main(): Promise<void> {
  const browser: Browser = await chromium.launch({ headless: CONFIG.headless });
  const context = await browser.newContext({
    locale: "fr-FR",
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  });
  // Fix tsx/esbuild + Playwright : esbuild injecte un helper `__name` dans les
  // fonctions passées à $$eval/evaluate, mais il n'existe pas côté navigateur.
  // On le déclare donc dans chaque page avant tout script.
  await context.addInitScript(() => {
    // @ts-expect-error - helper injecté pour le contexte navigateur
    window.__name = window.__name || ((fn: unknown) => fn);
  });

  const page = await context.newPage();

  // Mode "run once" : un seul tick puis sortie (pour un cron type GitHub Actions).
  // Activé par RUN_ONCE=1. Sinon, boucle continue (PC/serveur perso).
  if (process.env.RUN_ONCE === "1") {
    console.log("Betclic boost bot — run unique (cron).");
    await tick(page);
    await browser.close();
    return;
  }

  console.log("Betclic boost bot démarré.");
  const jitter = () => CONFIG.pollIntervalMs + Math.random() * 10_000;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    await tick(page);
    await new Promise((r) => setTimeout(r, jitter()));
  }
}

// Ne lance le bot que si ce fichier est exécuté directement
// (pas quand il est importé, ex: par le script de test Telegram).
if (require.main === module) {
  main();
}
