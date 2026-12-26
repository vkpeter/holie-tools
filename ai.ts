/**
 * ai-keten: een kleine providerketen voor chat-completions, voor Deno en
 * Supabase Edge Functions.
 *
 * Probeert providers in een vaste volgorde en valt door naar de volgende bij een
 * fout, een lege of afgekapte inhoud, of een antwoord dat de aanroeper afkeurt.
 * Ondersteunt Google's gratis Gemini-API, de Lovable AI-gateway en DeepSeek,
 * alle drie OpenAI-compatibel. Spraak loopt standaard over de gratis route met
 * Lovable als terugval; beeld loopt over Meta's Muse Image met Lovable als
 * terugval (zie `metaBeeld` en `lovableBeeld`).
 *
 * ⚠️ DeepSeek V4 denkt standaard na (effort "high"). Die redeneertokens tellen
 * mee in `max_tokens` en worden als output aangerekend. Met een krappe limiet
 * breekt het antwoord af of blijft het leeg. Deze keten zet het denkwerk daarom
 * altijd uit (`thinking: { type: "disabled" }`), tenzij `deepseekDenken` aan staat.
 *
 * Sinds 0.22.0 loopt elke aanroep onder het AI-beleid zodra het project bekend is (zie
 * `stelAiBeleidIn` en `beleid.ts`): uitsluitingen per soort gegevens, projectregels, voorrang.
 *
 * @module
 */

import {
  type AiBeleid,
  type AiType,
  BELEID_PUBLIEKE_SLEUTEL,
  BELEID_URL,
  BeleidLeeg,
  controleerEnvelop,
  type Gegevens,
  geldendeToelating,
  type KeuzeStap,
  type KeuzeUitslag,
  kiesProviders,
  NOODBELEID,
  type StapVerslag,
  valideerBeleid,
} from "./beleid.ts";

export type {
  AiBeleid,
  AiType,
  Gegevens,
  KeuzeStap,
  KeuzeUitslag,
  StapVerslag,
} from "./beleid.ts";
export {
  BELEID_PUBLIEKE_SLEUTEL,
  BELEID_URL,
  controleerEnvelop,
  kiesProviders,
  NOODBELEID,
  ondertekenBeleid,
  valideerBeleid,
} from "./beleid.ts";
export type { BeleidEnvelop } from "./beleid.ts";

/** Deze pakketversie; gaat mee bij het ophalen zodat Tickbook ziet wie welke versie draait. */
export const PAKKET_VERSIE = "0.51.1";

/**
 * `meta` doet beeld-uit (`genereerBeeld`, endpoint `ENDPOINT.meta`) en sinds 0.33.0 ook gewone
 * tekst in `callAi` (OpenAI-vorm op `META_CHAT_ENDPOINT`, Muse). Tools en beeld-in zijn voor
 * meta NIET nagemeten en zijn uitgesloten; ook `transcribeerAudio` kan hij niet.
 *
 * `scaleway` (sinds 0.51.0) is DeepSeek op de Generative APIs van Scaleway (Parijs), de laatste
 * schakel voor tekst en tools. Beeld-in is er niet nagemeten en is uitgesloten.
 */
export type AiProvider =
  | "gemini"
  | "lovable"
  | "deepseek"
  | "anthropic"
  | "meta"
  | "scaleway";

export const STANDAARD_MODELLEN = {
  /**
   * Tekst op Google's eigen gratis API. Staat in de standaardvolgorde NA Claude
   * en DeepSeek en vóór Lovable: Claude gaat voor (Peter, 28-10-2026), DeepSeek
   * is spotgoedkoop en heeft geen dagplafond, gemini pakt gratis wat die twee
   * laten vallen, en Lovable is het laatste vangnet.
   *
   * Gemeten 19-09-2026, echte calls op `gemini-3.5-flash-lite`:
   *     gewone tekst                     HTTP 200
   *     response_format json_object      HTTP 200, geldige JSON
   *     tools / function calling         HTTP 200, tool_call terug
   *     thinking: {type:"disabled"}      HTTP 400 "Unknown name"
   *
   * ⚠️ Dat laatste veld is DeepSeek-specifiek en mag hier NOOIT heen. Het zit
   * daarom in `bouwDeepseekBody` en niet in de gedeelde body - die scheiding is
   * wat deze provider bruikbaar maakt. Breekt iemand die open, dan faalt elke
   * tekst-call met een 400, en dat is een 4xx: de keten herkanst niet.
   */
  gemini: "gemini-3.5-flash-lite",
  lovable: "google/gemini-3-flash-preview",
  // De naam die de API zelf teruggeeft; `deepseek-v4-flash` was een stille alias (gemeten 22-11-2026).
  deepseek: "deepseek-flash",
  /**
   * Meta Muse op `META_CHAT_ENDPOINT` (OpenAI-vorm, Bearer META_MODEL_API_KEY), laatste schakel
   * van de tekstketen (Peter, 9-11-2026). Modellen nagemeten op de VPS (GET /v1/models):
   * muse-spark-1.3, muse-spark-1.2, muse-ember-1.0, muse-wonder-1.0. Prijs, function calling
   * en beeld-in zijn NIET nagemeten.
   */
  meta: "muse-spark-1.3",
  /**
   * DeepSeek bij Scaleway (Parijs, OpenAI-vorm), laatste schakel (Peter, 22-12-2026) voor als het
   * tegoed bij DeepSeek zelf op is. Gemeten: tekst en tools HTTP 200 in 0,7 s, denkwerk apart in
   * `reasoning_content`. V4.1 en niet V4 (`deepseek-v4-flash-0731`, half zo duur): van 32 Nederlandse
   * proefmails had V4 er 2 met Engels of kapotte JSON, V4.1 geen.
   */
  scaleway: "deepseek-v4.1-flash-1214",
  /** Spraak bij Scaleway (Parijs), EUR 0,003 per minuut. */
  scalewayAudio: "whisper-large-v3",
  deepseekBeeld: "deepseek-v4-flash-vision-exp",
  /**
   * Claude Haiku 5.5 op Anthropic's eigen Messages API, sinds 0.15.0 de
   * schakel tussen de gratis Gemini-route en de betalende Lovable-gateway.
   *
   * Waarom vóór Lovable: Peters Claude Max-abonnement geeft elke maand USD 100
   * API-tegoed dat op het einde van de maand vervalt (gekoppeld 16-10-2026).
   * Wat hier draait, kost dus niets extra tot dat tegoed op is. Peter,
   * 16-10-2026: "die gratis 100$ credits van claude mag je ook instellen als
   * backup".
   *
   * USD 0,10 in / 0,50 uit per M tokens tot 100.000 tokens per verzoek,
   * daarboven vijf keer zoveel. ⚠️ Nieuwe tokenizer: dezelfde tekst telt
   * ongeveer 1,25 keer zoveel tokens als bij Haiku 4.5.
   *
   * ⚠️ Geen OpenAI-vorm: `bouwAnthropicBody` vertaalt de berichten, tools en
   * het antwoord. `temperature` gaat er NOOIT heen (Haiku 5.5 geeft een 400 op
   * een niet-standaardwaarde), en een afgedwongen tool wordt `auto` met een
   * instructie, want denkwerk staat aan en verdraagt geen afgedwongen tool.
   */
  anthropic: "claude-haiku-5-5",
  /**
   * Spraak naar tekst op de BETALENDE Lovable-gateway, in volgorde van voorkeur.
   * Dit is sinds 19-09-2026 de TERUGVAL, niet de standaard: `AUDIO_PROVIDERS`
   * probeert eerst Google's gratis API (`geminiAudio`) en komt hier pas uit als
   * het gratis dagquotum op is of `GEMINI_API_KEY` ontbreekt.
   *
   * ⚠️ De modelnamen hieronder dragen het voorvoegsel `google/`, die van
   * `geminiAudio` niet. Dat is geen slordigheid maar het verschil tussen de twee
   * routes: een naam overnemen van de ene naar de andere geeft een 404.
   *
   * ⚠️ DE PRIJS ZIT OP DE AUDIO-MODALITEIT, NIET OP TEKST. Deze lijst stond eerst
   * op 3-flash-preview en daarna kort op 2.5-flash, met "40% goedkoper" als
   * motivering. Dat was fout: die $0,30 was het TEKST-tarief. De gateway rekent
   * audio apart aan (`pricing.input.audio` in GET /v1/models, publiek op te
   * vragen). Gemeten 16-09-2026, per M audio-input:
   *     gemini-2.5-flash-lite   $0,30  (uit $0,40)   <- DEPRECATED, eruit 20-09-2026
   *     gemini-3.1-flash-lite   $0,50  (uit $1,50)   <- standaard
   *     gemini-2.5-flash        $1,00  (uit $2,50)   <- terugval
   *     gemini-3-flash-preview  $1,00  (uit $3,00)
   * De twee die hier vóór 16-09-2026 stonden waren de duurste van het stel.
   *
   * ☑️ 2.5-flash-lite is hier op 20-09-2026 UITGEHAALD, ruim voor zijn
   * vervaldatum van 28-01-2027. Hij stond hier sinds 16-09-2026 bewust als
   * goedkoopste ($0,30 tegenover $0,50), met de vervaldatum als aanvaard risico.
   *
   * Wat die afweging omdraaide: sinds 19-09-2026 staat `AUDIO_PROVIDERS` op
   * `["gemini", "lovable"]`, dus deze lijst is de terugval op de GRATIS route en
   * draait enkel wanneer Google's dagquotum op is. Het prijsverschil tussen
   * $0,30 en $0,50 geldt dan over een handvol calls, terwijl een vervallend
   * model in een vangnet een stille faalvorm is: precies wanneer je erop
   * terugvalt, blijkt hij weg. Nagemeten 20-09-2026 op `GET /v1/models`:
   * `2.5-flash-lite` staat op `deprecated: true`, `3.1-flash-lite` niet.
   *
   * Daarmee is de januari-herinnering overbodig geworden (Peter, 20-09-2026:
   * "dan kunnen we die todoist van januari ook al afsluiten").
   *
   * ☠️ RECHTVAARDIG DEZE MODELLEN NIET OP KWALITEIT. Bij een test met zeven
   * ingesproken zinnen (16-09-2026) maakten de twee toen geteste modellen allebei
   * een fout: 2.5-flash miste een "twee" en gaf "Mmm." op gemompel,
   * 3-flash-preview verzon op drie seconden STILTE een volledig cannelloni-recept
   * van ruim 1500 kcal. Geen van de modellen in deze lijst is op die zinnen
   * getoetst.
   *
   * ⛔ Reken dus niet op het model om te weigeren. Een transcriptiemodel dat
   * twijfelt vult plausibel aan; de AANROEPER hoort te toetsen of de hoeveelheid
   * tekst bij de duur van de opname past. Dat vangnet is meer waard dan de
   * modelkeuze zelf, want het werkt ongeacht wat hier staat.
   */
  lovableAudio: [
    "google/gemini-3.1-flash-lite",
    "google/gemini-2.5-flash",
  ],
  /**
   * Spraak naar tekst op Google's EIGEN gratis API, goedkoopste route eerst.
   * Dit is de standaard: `AUDIO_PROVIDERS` zet `gemini` vóór `lovable`, zodat
   * spraak gratis loopt en pas naar de betalende gateway valt als het quotum op
   * is (429) of de sleutel ontbreekt.
   *
   * WAAROM GRATIS MAG, OOK VOOR GEBRUIKERSDATA (nagemeten 19-09-2026 op
   * ai.google.dev/gemini-api/terms). Google gebruikt standaard wél gratis input
   * om modellen te trainen, MAAR de voorwaarden zeggen letterlijk: "If you're in
   * the European Economic Area, Switzerland, or the United Kingdom, the terms
   * under 'How Google uses Your Data' in 'Paid Services' apply to all Services,
   * including Google AI Studio and unpaid quota in the Gemini API, even though
   * they are offered free of charge." Wij zitten in Belgie, dus geen training op
   * onze prompts.
   * ⚠️ Dat is een REGIOREGEL, geen producteigenschap. Draait dit ooit vanaf een
   * server buiten de EEA, dan vervalt die bescherming stilzwijgend.
   *
   * ☠️ `gemini-2.5-flash-lite` STAAT HIER BEWUST NIET. Dat model draait nog wel
   * via de Lovable-gateway, maar Google geeft op de eigen API een 404 terug:
   * "no longer available to new users". Een modelnaam die bij de ene route werkt
   * is dus geen bewijs dat hij bij de andere bestaat.
   *
   * Gemeten 19-09-2026, echte call met een WAV van 0,5 s stilte:
   *     gemini-3.5-flash-lite   HTTP 200, "NIETS_VERSTAAN"   <- standaard
   *     gemini-3.1-flash-lite   HTTP 200, "NIETS_VERSTAAN"   <- terugval
   *     gemini-2.5-flash        HTTP 200, maar LEGE inhoud   <- niet gebruiken
   *     gemini-2.5-flash-lite   HTTP 404, ingetrokken
   *
   * Beide gekozen modellen gaven het afgesproken NIETS_VERSTAAN op stilte in
   * plaats van iets te verzinnen. Dat is één meting op één stil fragment en
   * GEEN kwaliteitsoordeel: de poort bij de aanroeper die toetst of de
   * hoeveelheid tekst bij de duur past, blijft even hard nodig.
   *
   * Limieten gelden PER PROJECT, niet per sleutel: een tweede sleutel in
   * hetzelfde Google-project deelt hetzelfde dagquotum.
   */
  geminiAudio: [
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
  ],
  /**
   * Beeldgeneratie, goedkoopste eerst. Enkel Lovable: DeepSeek is tekst-only.
   *
   * ⛔ DE GRATIS GEMINI-API KAN DIT NIET. Niet opnieuw uitzoeken. Gemeten
   * 19-09-2026 met een verse AI Studio-sleutel zonder billing: een echte call
   * naar `gemini-3.1-flash-lite-image` én naar `gemini-2.5-flash-image` gaf
   * meteen HTTP 429 RESOURCE_EXHAUSTED, "You exceeded your current quota", op de
   * ALLEREERSTE call. Het gratis quotum voor beeldmodellen is dus nul, niet
   * krap. De modellen staan wél in `GET /v1/models` - die lijst zegt dus niets
   * over wat je sleutel mag.
   *
   * ⚠️ Verwar dit niet met de AI Studio-playground, waar beeld wél gratis is.
   * Dat is de webinterface, niet de API.
   *
   * Spraak liep dezelfde dag wél gratis: zie `geminiAudio`. Beeld blijft
   * daarom op de betalende Lovable-gateway.
   *
   * DE PRIJS ZIT OP DE BEELD-MODALITEIT, NIET OP TEKST. Vergelijk op
   * `pricing.output.image` uit `GET /v1/models` (publiek, geen sleutel nodig),
   * niet op `pricing.input.text`. Bij een artikelbeeld domineert de beelduitvoer
   * de kost volledig, dus een model met dure tekst-input maar goedkope
   * beelduitvoer is nog altijd de betere keuze. Gemeten 16-09-2026, per M
   * beeld-uit:
   *     gpt-image-1-mini              $  8   DEPRECATED, geen einddatum
   *     gemini-2.5-flash-image        $ 30   DEPRECATED, verloopt 15-03-2027
   *     gemini-3.1-flash-lite-image   $ 30   actief      <- standaard
   *     gpt-image-2                   $ 30   actief
   *     gemini-3.1-flash-image        $ 60   actief
   *     gemini-3-pro-image            $120   actief
   *
   * DE TERUGVAL MOET EVEN DUUR ZIJN ALS HET EERSTE MODEL. Springt hij in omdat
   * het eerste model wegvalt, dan mag dat de kost niet verdubbelen: dat is
   * precies het moment waarop niemand naar de factuur kijkt.
   * `gemini-3.1-flash-image` ($60) stond hier daarom even en is er weer uit.
   *
   * De oude tweede plaats bij Eendje was `gemini-3.1-flash-image-preview`, en
   * die id BESTAAT NIET op de gateway (nagemeten over 44 modellen). Er was daar
   * dus feitelijk geen terugval: viel het eerste model weg, dan liep de tweede
   * poging op een onbekend model.
   *
   * GEEN OpenAI-modellen (Peter, 16-09-2026). `gpt-image-2` is even duur en niet
   * vervallend, maar staat er bewust niet in. Niet opnieuw voorstellen.
   *
   * Vóór 15-03-2027 verloopt de terugval. Binnen Google blijft dan enkel de
   * $60-variant over; kijk of er tegen die tijd iets nieuws op $30 staat.
   */
  lovableBeeld: [
    "google/gemini-3.1-flash-lite-image",
    "google/gemini-2.5-flash-image",
  ],
  /**
   * Beeld rechtstreeks bij Meta (Meta Model API), sinds 0.14.0 de eerste keuze
   * vóór Lovable. Afgelezen 07-10-2026:
   *   - prijs: $0,01 per gelukt beeld, vast, los van formaat of redeneerwerk
   *     (dev.meta.ai/docs/image-generation). De goedkoopste Lovable-modellen
   *     kosten $0,0336 per beeld (1.120 tokens aan $30 per M).
   *   - kwaliteit: Elo 1115 tegen 1095 voor `gemini-3.1-flash-lite-image` op de
   *     text-to-image-ranglijst van Artificial Analysis.
   *   - `size` bepaalt de verhouding; de Gemini-modellen negeren een gevraagde
   *     verhouding en leveren vierkant.
   *
   * ⚠️ De terugval (Lovable) is hier 3,4x duurder dan het eerste model. Dat
   * breekt de regel "terugval even duur" hierboven, bewust: er is geen tweede
   * leverancier op $0,01 zonder nog een account. Zie je de terugval vaak
   * inspringen, dan is dat een kostensignaal en geen detail.
   *
   * ⚠️ Zonder `META_MODEL_API_KEY` wordt deze provider overgeslagen en loopt
   * alles zoals voorheen over Lovable.
   */
  metaBeeld: ["muse-image-1.0"],
} as const;

/** Audioformaten die de Lovable-gateway aanvaardt voor `input_audio`. */
export const AUDIO_FORMATEN = [
  "wav",
  "mp3",
  "ogg",
  "flac",
  "aac",
  "aiff",
] as const;

export type AudioFormaat = typeof AUDIO_FORMATEN[number];

/**
 * Videoformaten die als VIDEO-deel meegaan in plaats van als `input_audio`.
 *
 * ⚠️ Dit is een ander bericht-onderdeel, geen ander formaat van hetzelfde: de
 * gateway verwacht `{ type: "video", video: { data, format } }` waar audio
 * `{ type: "input_audio", input_audio: { data, format } }` krijgt. Wie een mp4
 * als `input_audio` aanbiedt, krijgt een weigering of een leeg antwoord terug.
 *
 * Toegevoegd 17-09-2026 voor Tickbook: doorgestuurde video's in Telegram werden
 * daar met een eigen fetch getranscribeerd, omdat dit pakket ze niet aankon.
 *
 * ☠️ `webm` staat er BEWUST NIET in. De test "weigert een formaat dat het model
 * niet kan lezen" legt een eerdere meting vast: de gateway weigert webm niet
 * netjes maar verzint een plausibel klinkende transcriptie, en een verzonnen
 * transcript dat als echt doorgaat is erger dan een fout. Die meting ging over
 * webm als `input_audio`; of het als video-deel wel klopt is NIET gemeten. Tot
 * iemand dat meet blijft webm geweigerd. Zet het er niet bij "omdat het logisch
 * lijkt".
 */
export const VIDEO_FORMATEN = [
  "mp4",
  "mov",
] as const;

export type VideoFormaat = typeof VIDEO_FORMATEN[number];

/** Alles wat `transcribeerAudio` aankan: audio of video. */
export type MediaFormaat = AudioFormaat | VideoFormaat;

/** Hoort dit formaat bij de videokant? */
export function isVideoFormaat(formaat: string): formaat is VideoFormaat {
  return (VIDEO_FORMATEN as readonly string[]).includes(formaat);
}

/**
 * Audioformaten die bij Gemini via de EIGEN `generateContent`-route gaan in plaats
 * van de OpenAI-compatibele route. Die laatste aanvaardt enkel wav en mp3 en gaf op
 * ogg een 400 (gemeten 1-11-2026, Telegram-spraakberichten in Tickbook). De eigen
 * route las dezelfde ogg goed met `gemini-3.5-flash-lite` en `gemini-3.1-flash-lite`,
 * zonder denktokens. Enkel ogg staat erin: de andere formaten werken op de
 * OpenAI-route en zijn daar getoetst.
 */
export const GEMINI_NATIEF_FORMATEN = ["ogg"] as const;

const AUDIO_MIME: Record<string, string> = {
  wav: "audio/wav",
  mp3: "audio/mp3",
  ogg: "audio/ogg",
  flac: "audio/flac",
  aac: "audio/aac",
  aiff: "audio/aiff",
};

/** Adres van Gemini's eigen `generateContent` voor dit model. */
export function geminiNatiefAdres(model: string): string {
  return `https://generativelanguage.googleapis.com/v1beta/models/${
    encodeURIComponent(model)
  }:generateContent`;
}

/** Request-body voor een transcriptie via Gemini's eigen route. */
export function bouwGeminiAudioBody(o: {
  systeem: string;
  opdracht: string;
  base64: string;
  formaat: string;
  maxTokens: number;
  temperature: number;
}): Record<string, unknown> {
  return {
    systemInstruction: { parts: [{ text: o.systeem }] },
    contents: [{
      role: "user",
      parts: [
        {
          inline_data: {
            mime_type: AUDIO_MIME[o.formaat] ?? `audio/${o.formaat}`,
            data: o.base64,
          },
        },
        { text: o.opdracht },
      ],
    }],
    generationConfig: {
      maxOutputTokens: o.maxTokens,
      temperature: o.temperature,
    },
  };
}

/**
 * Zet een antwoord van Gemini's eigen route om naar de OpenAI-vorm
 * (`choices[0].message.content`, `usage`), zodat `transcribeerAudio` één pad houdt.
 * Denkdelen (`thought: true`) tellen niet als tekst.
 */
// deno-lint-ignore no-explicit-any
export function leesGeminiNatief(ruw: any): any {
  // deno-lint-ignore no-explicit-any
  const delen: any[] = ruw?.candidates?.[0]?.content?.parts ?? [];
  const tekst = delen
    .filter((d) => d?.thought !== true && typeof d?.text === "string")
    .map((d) => d.text)
    .join("");
  const u = ruw?.usageMetadata;
  return {
    choices: [{
      message: { content: tekst },
      finish_reason: ruw?.candidates?.[0]?.finishReason,
    }],
    usage: u
      ? {
        prompt_tokens: Number(u.promptTokenCount ?? 0),
        completion_tokens: Number(u.candidatesTokenCount ?? 0) +
          Number(u.thoughtsTokenCount ?? 0),
        total_tokens: Number(u.totalTokenCount ?? 0),
        ...(Number(u.cachedContentTokenCount) > 0
          ? {
            prompt_tokens_details: {
              cached_tokens: Number(u.cachedContentTokenCount),
            },
          }
          : {}),
      }
      : undefined,
    ...(typeof ruw?.modelVersion === "string"
      ? { model: ruw.modelVersion }
      : {}),
    ...(ruw?.error ? { error: ruw.error } : {}),
  };
}

const ENDPOINT: Record<AiProvider, string> = {
  /**
   * Google's eigen OpenAI-compatibele endpoint. Neemt dezelfde payload als de
   * Lovable-gateway aan (`input_audio` met base64 + format), dus de bestaande
   * aanroepers hoeven niets te veranderen. Gemeten 19-09-2026 met een
   * WAV van een halve seconde stilte: HTTP 200 en exact "NIETS_VERSTAAN" terug.
   */
  gemini:
    "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
  lovable: "https://ai.gateway.lovable.dev/v1/chat/completions",
  deepseek: "https://api.deepseek.com/chat/completions",
  /** Messages API, GEEN chat-completions: zie `bouwAnthropicBody`. */
  anthropic: "https://api.anthropic.com/v1/messages",
  /** Beeldgeneratie, GEEN chat-completions. Enkel voor `genereerBeeld`. Tekst: `META_CHAT_ENDPOINT`. */
  meta: "https://api.meta.ai/v1/images/generations",
  scaleway: "https://api.scaleway.ai/v1/chat/completions",
};

/** Meta Muse als chatprovider (OpenAI-vorm); nagemeten 9-11-2026 op de VPS (400 bij lege messages). */
export const META_CHAT_ENDPOINT = "https://api.meta.ai/v1/chat/completions";

const SLEUTEL_VAR: Record<AiProvider, string> = {
  gemini: "GEMINI_API_KEY",
  lovable: "LOVABLE_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  meta: "META_MODEL_API_KEY",
  scaleway: "HOLIE_SCW_SECRET_KEY",
};

/** Tokenverbruik zoals de provider het teruggeeft. */
export interface AiVerbruik {
  prompt_tokens?: number;
  completion_tokens?: number;
  [sleutel: string]: unknown;
}

/** Wat een hook te zien krijgt na elke poging. */
export interface AiPoging {
  label: string;
  provider: string;
  model: string;
  duurMs: number;
  /** HTTP-status, 0 bij een netwerkfout of timeout. */
  status: number;
  finishReason?: string;
  usage?: AiVerbruik;
  /** Het model dat de provider zegt te hebben bediend (`response.model`), kan afwijken van `model` (sinds 0.47.0). */
  modelBediend?: string;
  /** DeepSeek `system_fingerprint`: wisselt als de backend wisselt (sinds 0.47.0). */
  systemFingerprint?: string;
  /** Lengte van de ontvangen inhoud in tekens, als er een antwoord was. */
  lengte?: number;
  /** Omschrijving van wat er misliep; leeg bij succes. */
  fout?: string;
  /** Type aansturing onder beleid (sinds 0.22.0). */
  type?: AiType;
  /** Soort gegevens onder beleid (sinds 0.22.0). */
  gegevens?: Gegevens;
  /** Niet de eerste provider in de gekozen volgorde. */
  terugval?: boolean;
}

export interface AiOpties extends BeleidOpties {
  /** Naam in de logregels. */
  label: string;
  /** Enkel meegestuurd als je hem opgeeft; anders kiest de provider. */
  maxTokens?: number;
  /** Enkel meegestuurd als je hem opgeeft; anders kiest de provider. */
  temperature?: number;
  /**
   * Gaat mee als `response_format`, bv. `{ type: "json_object" }` om JSON af te
   * dwingen. Beide providers zijn OpenAI-compatibel.
   */
  responseFormat?: Record<string, unknown>;
  /**
   * Standaard `["anthropic", "gemini", "lovable", "deepseek"]`: Claude eerst
   * (Peter, 28-10-2026), dan gratis, dan Lovable (tot `LOVABLE_ACTIEF_TOT`,
   * 7-11-2026), dan de rest. Zonder `ANTHROPIC_API_KEY` wordt Claude
   * overgeslagen en loopt alles als voorheen.
   */
  volgorde?: AiProvider[];
  /** Standaard `gemini-3.5-flash-lite`, op Google's gratis API. */
  geminiModel?: string;
  lovableModel?: string;
  /** Standaard `claude-haiku-5-5`. */
  anthropicModel?: string;
  /**
   * Prompt caching voor Claude (sinds 0.30.0). Standaard `"5m"`: het vaste deel (tools + system)
   * krijgt een breakpoint, zodat een herhaalde aanroep het voor een tiende van de prijs leest.
   * Zet `"1h"` als dezelfde aanroep meer dan 5 minuten maar minder dan een uur uit elkaar
   * herhaalt (schrijven kost dan 2x i.p.v. 1,25x), en `false` om het uit te zetten.
   * Alles wat per aanroep verschilt (datum, gebruikersdata) hoort in het user-bericht, niet in
   * een system-bericht: elk verschil in het vaste deel maakt de cache ongeldig.
   */
  cacheTtl?: "5m" | "1h" | false;
  /**
   * Het vaste deel van het system-bericht (sinds 0.34.0): tekst die bij elke aanroep gelijk is
   * (instructies, profiel, criteria). Krijgt het cache-breakpoint. Alles wat per aanroep
   * verschilt hoort in `systemVariabel` of in een system-bericht in `messages`: dat komt NA het
   * breakpoint en maakt de cache dus niet ongeldig. Andere providers krijgen beide delen
   * samengevoegd als één system-bericht, vooraan.
   */
  systemVast?: string;
  /** Het variabele deel van het system-bericht (sinds 0.34.0), zie `systemVast`. Nooit gecachet. */
  systemVariabel?: string;
  /**
   * `"auto"` (sinds 0.34.0) zet daarbovenop een top-level `cache_control`: het breakpoint
   * schuift mee met het gesprek, zodat een multi-turn gesprek of een tool-lus elke beurt de
   * vorige beurten uit de cache leest. Standaard `"vast"` (enkel het breakpoint op system/tools).
   * Dezelfde TTL als `cacheTtl`; zonder cache (`cacheTtl: false`) geen effect.
   */
  cacheModus?: "vast" | "auto";
  /** Standaard `deepseek-flash`, met `beeld` het vision-model. */
  deepseekModel?: string;
  /** Model op Meta Muse (standaard `STANDAARD_MODELLEN.meta`). */
  metaModel?: string;
  /** Model op Scaleway (standaard `STANDAARD_MODELLEN.scaleway`). */
  scalewayModel?: string;
  /** Laat DeepSeek wél nadenken. Standaard uit, zie de modulekop. */
  deepseekDenken?: boolean;
  /**
   * `false` (sinds 0.39.0) zet het denkwerk van Claude uit: `thinking: {type: "disabled"}`,
   * en de extra denkruimte in `max_tokens` vervalt. Gemeten 16-11-2026 (Nilou, spraakanalyse,
   * Haiku 5.5): 1 item 2,2 s naar 1,2 s; 5 items 6,4 tot 7,3 s naar 2,0 tot 2,7 s.
   * Standaard (weggelaten of `true`) ongewijzigd. Enkel Haiku 5.5: Opus 5.5 en Sonnet 5.5
   * geven een 400 op `disabled`. Gaat enkel naar Anthropic, nooit naar de andere providers.
   */
  anthropicDenken?: boolean;
  /** De berichten bevatten een beeld. */
  beeld?: boolean;
  /**
   * Pogingen per provider, standaard 1. Een herkansing volgt op lege inhoud, 5xx, 429
   * of een netwerkfout (niet op een timeout of een extern afbreken), en met
   * `herkansBijAfkeuring` ook op een afgekeurd antwoord.
   */
  pogingen?: number;
  /** Afbreken na zoveel milliseconden per poging. */
  timeoutMs?: number;
  /** Extern afbreken, bv. een deadline voor de hele run. */
  signal?: AbortSignal;
  tools?: unknown[];
  toolChoice?: unknown;
  /** Naar welke providers de tools gaan. Standaard alle. */
  toolsVoor?: AiProvider[];
  /**
   * Lovable gaf 429 of 402. `"doorvallen"` (standaard) probeert de volgende
   * provider; `"throw"` stopt met een `AiQuotumFout`.
   */
  opQuotum?: "doorvallen" | "throw";
  /**
   * Keurt een antwoord af: dan komt de volgende provider aan de beurt, zonder herhaling,
   * tenzij `herkansBijAfkeuring` aan staat.
   */
  aanvaard?: (content: string, provider: string) => boolean;
  /** Een afgekeurd antwoord eerst opnieuw vragen bij dezelfde provider (binnen `pogingen`). */
  herkansBijAfkeuring?: boolean;
  /** Sleutels in plaats van de omgevingsvariabelen `LOVABLE_API_KEY` en `DEEPSEEK_API_KEY`. */
  sleutels?: Partial<Record<AiProvider, string>>;
  /** Na een geslaagde poging, bv. om verbruik weg te schrijven. Een fout hierin wordt genegeerd. */
  bijSucces?: (poging: AiPoging) => void | Promise<void>;
  /** Na elke mislukte poging. Een fout hierin wordt genegeerd. */
  bijFout?: (poging: AiPoging) => void | Promise<void>;
}

export interface AiAntwoord {
  content: string;
  // deno-lint-ignore no-explicit-any
  toolCall?: any;
  // deno-lint-ignore no-explicit-any
  toolCalls?: any[];
  /** `lovable`, `deepseek` of `deepseek-vision`. */
  provider: string;
  model: string;
  finishReason?: string;
  usage?: AiVerbruik;
  /** Het model dat de provider zegt te hebben bediend (`response.model`; sinds 0.47.0). */
  modelBediend?: string;
  /** DeepSeek `system_fingerprint` (sinds 0.47.0). */
  systemFingerprint?: string;
  /** Onder beleid: type, soort gegevens en of het een terugval was (sinds 0.22.0). */
  type?: AiType;
  gegevens?: Gegevens;
  terugval?: boolean;
}

/** Lovable weigerde op quotum en de aanroeper vroeg `opQuotum: "throw"`. */
export class AiQuotumFout extends Error {
  readonly status: 402 | 429;
  constructor(status: 402 | 429) {
    super(status === 429 ? "RATE_LIMIT_429" : "CREDITS_402");
    this.name = "AiQuotumFout";
    this.status = status;
  }
}

/** Geen enkele provider leverde een bruikbaar antwoord. */
export class AiOnbeschikbaar extends Error {
  /** Status van de laatste poging, 0 bij een netwerkfout. */
  readonly status: number;
  constructor(bericht: string, status: number) {
    super(bericht);
    this.name = "AiOnbeschikbaar";
    this.status = status;
  }
}

/**
 * De request-body voor DeepSeek. Staat apart zodat een test kan vastleggen dat
 * de denkvlag meegaat; inline kan een refactor hem stil laten vallen.
 */
export function bouwDeepseekBody(opties: {
  model: string;
  messages: unknown[];
  maxTokens?: number;
  temperature?: number;
  denken?: boolean;
}): Record<string, unknown> {
  return {
    model: opties.model,
    messages: opties.messages,
    ...limieten(opties.maxTokens, opties.temperature),
    thinking: { type: opties.denken ? "enabled" : "disabled" },
  };
}

/** Zonder `maxTokens` van de aanroeper; de Messages API eist het veld. */
const ANTHROPIC_MAX_TOKENS = 16000;

/**
 * Ruimte voor het denkwerk van Claude, BOVENOP de `maxTokens` van de aanroeper.
 *
 * ☠️ Haiku 5.5 denkt standaard mee (adaptief, ook op effort `low`) en dat denkwerk
 * telt mee in `max_tokens`. Gemeten 1-11-2026, synoniemen voor 40 producten:
 * bij `max_tokens` 4000 gingen ~3100 tokens naar denkwerk en brak het JSON-antwoord
 * af (`stop_reason: max_tokens`); bij 16000 klaar na 2381 tokens in totaal. Foodie
 * viel daardoor op ELKE batch terug op DeepSeek. Hoeveel het model denkt, schommelt
 * per aanroep, dus een krappe limiet faalt willekeurig.
 *
 * `maxTokens` van de aanroeper blijft de maat voor het ANTWOORD (en voor de andere
 * providers); voor Claude komt deze ruimte erbij. Denken uitzetten kan niet
 * model-onafhankelijk: Opus 5.5 en Sonnet 5.5 geven een 400 op `disabled`.
 */
const ANTHROPIC_DENKRUIMTE = 8000;

// deno-lint-ignore no-explicit-any
type Blok = Record<string, any>;

/** Tekst uit een OpenAI-`content`: een string of een lijst delen. */
function tekstVan(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((d) => d && typeof d === "object" && d.type === "text")
    .map((d) => String(d.text ?? ""))
    .join("\n");
}

/** Een OpenAI-inhoudsdeel als Anthropic-blok, of `undefined` als het niet past. */
function anthropicDeel(deel: unknown): Blok | undefined {
  if (!deel || typeof deel !== "object") return undefined;
  const d = deel as Blok;
  if (d.type === "text") return { type: "text", text: String(d.text ?? "") };
  if (d.type === "image_url") {
    const url = String(d.image_url?.url ?? d.image_url ?? "");
    const data = url.match(/^data:([^;]+);base64,(.*)$/s);
    return data
      ? {
        type: "image",
        source: { type: "base64", media_type: data[1], data: data[2] },
      }
      : { type: "image", source: { type: "url", url } };
  }
  return undefined;
}

/**
 * De request-body voor Anthropic's Messages API, vertaald uit de OpenAI-vorm
 * die de rest van dit pakket spreekt. Staat apart zodat een test kan
 * vastleggen wat er NIET heen mag.
 *
 * - System-berichten worden het `system`-veld.
 * - `tool`-berichten worden `tool_result`-blokken in een user-bericht, en
 *   `tool_calls` van de assistent worden `tool_use`-blokken.
 * - ⛔ `temperature` gaat nooit mee: Haiku 5.5 geeft een 400 op elke
 *   niet-standaardwaarde, en een 400 herkanst de keten niet.
 * - Een afgedwongen tool (`required` of een naam) wordt `auto` met een
 *   instructie in `system`: met denkwerk aan aanvaardt de API geen
 *   afgedwongen tool.
 * - `response_format` `json_object` bestaat hier niet zonder schema; het wordt
 *   een instructie in `system`.
 */
export function bouwAnthropicBody(opties: {
  model: string;
  messages: unknown[];
  maxTokens?: number;
  tools?: unknown[];
  toolChoice?: unknown;
  responseFormat?: Record<string, unknown>;
  cacheTtl?: "5m" | "1h" | false;
  systemVast?: string;
  systemVariabel?: string;
  cacheModus?: "vast" | "auto";
  /** `false` zet het denkwerk uit (`thinking: disabled`, zonder denkruimte). Zie `AiOpties.anthropicDenken`. */
  denken?: boolean;
}): Record<string, unknown> {
  const cacheTtl = opties.cacheTtl === undefined ? "5m" : opties.cacheTtl;
  const markering = cacheTtl
    ? {
      cache_control: cacheTtl === "1h"
        ? { type: "ephemeral", ttl: "1h" }
        : { type: "ephemeral" },
    }
    : {};
  const systeem: string[] = [];
  // Vaste instructies die de body zelf toevoegt (afgedwongen tool, JSON-antwoord).
  const instructies: string[] = [];
  const berichten: { role: string; content: Blok[] }[] = [];
  const voegToe = (role: string, blokken: Blok[]) => {
    if (blokken.length === 0) return;
    const vorige = berichten[berichten.length - 1];
    if (vorige?.role === role) vorige.content.push(...blokken);
    else berichten.push({ role, content: blokken });
  };

  for (const m of opties.messages) {
    if (!m || typeof m !== "object") continue;
    const b = m as Blok;
    if (b.role === "system") {
      const t = tekstVan(b.content);
      if (t) systeem.push(t);
    } else if (b.role === "tool") {
      voegToe("user", [{
        type: "tool_result",
        tool_use_id: String(b.tool_call_id ?? ""),
        content: tekstVan(b.content) || String(b.content ?? ""),
      }]);
    } else {
      const role = b.role === "assistant" ? "assistant" : "user";
      const blokken: Blok[] = typeof b.content === "string"
        ? (b.content ? [{ type: "text", text: b.content }] : [])
        : Array.isArray(b.content)
        ? b.content.map(anthropicDeel).filter((x): x is Blok => !!x)
        : [];
      if (role === "assistant" && Array.isArray(b.tool_calls)) {
        for (const tc of b.tool_calls) {
          let input: unknown = {};
          try {
            input = JSON.parse(tc?.function?.arguments || "{}");
          } catch {
            input = {};
          }
          blokken.push({
            type: "tool_use",
            id: String(tc?.id ?? ""),
            name: String(tc?.function?.name ?? ""),
            input,
          });
        }
      }
      voegToe(role, blokken);
    }
  }

  const body: Record<string, unknown> = {
    model: opties.model,
    max_tokens: opties.maxTokens !== undefined
      ? opties.maxTokens + (opties.denken === false ? 0 : ANTHROPIC_DENKRUIMTE)
      : ANTHROPIC_MAX_TOKENS,
    messages: berichten,
    // Een vangnet, geen denkwerk: laag houdt het goedkoop en snel.
    output_config: { effort: "low" },
  };
  if (opties.denken === false) body.thinking = { type: "disabled" };

  if (opties.tools && opties.tools.length > 0) {
    body.tools = opties.tools.map((t) => {
      const f = (t as Blok)?.function ?? t;
      return {
        name: f.name,
        ...(f.description ? { description: f.description } : {}),
        input_schema: f.parameters ?? { type: "object", properties: {} },
      };
    });
    const keuze = opties.toolChoice as Blok | string | undefined;
    if (keuze === "none") body.tool_choice = { type: "none" };
    else if (keuze === "required") {
      instructies.push(
        "Gebruik een van de beschikbare tools voor je antwoord.",
      );
    } else if (keuze && typeof keuze === "object") {
      const naam = keuze.function?.name ?? keuze.name;
      if (naam) instructies.push(`Gebruik de tool ${naam} voor je antwoord.`);
    }
  }

  if (opties.responseFormat?.type === "json_object") {
    instructies.push(
      "Antwoord uitsluitend met één geldig JSON-object, zonder uitleg en zonder codeblok.",
    );
  }
  // Vast deel (gecachet) en variabel deel (erachter, nooit gecachet). Zonder `systemVast`
  // blijft het gedrag van vóór 0.34.0: alles uit `messages` is het vaste deel.
  const vast = opties.systemVast
    ? [opties.systemVast, ...instructies]
    : [...systeem, ...instructies];
  const variabel = [
    ...(opties.systemVast ? systeem : []),
    ...(opties.systemVariabel ? [opties.systemVariabel] : []),
  ];
  if (vast.length > 0 || variabel.length > 0) {
    // Eén breakpoint op het einde van het vaste deel dekt tools + system (volgorde
    // tools > system > messages). Onder het minimum van het model (512 tokens voor
    // Haiku 5.5 en Sonnet 5.5) wordt er stil niets gecachet: geen fout, geen meerkost.
    const blokken: Blok[] = [];
    if (vast.length > 0) {
      blokken.push({ type: "text", text: vast.join("\n\n"), ...markering });
    }
    if (variabel.length > 0) {
      blokken.push({ type: "text", text: variabel.join("\n\n") });
    }
    body.system = cacheTtl ? blokken : blokken.map((b) => b.text).join("\n\n");
  }
  if (
    cacheTtl && vast.length === 0 && Array.isArray(body.tools) &&
    body.tools.length > 0
  ) {
    // Geen vast system, wel tools (ook als er enkel een variabel deel is): het breakpoint op
    // de laatste tool, zodat de tools gecachet blijven.
    const tools = body.tools as Blok[];
    tools[tools.length - 1] = { ...tools[tools.length - 1], ...markering };
  }
  if (cacheTtl && opties.cacheModus === "auto") {
    // Automatisch breakpoint dat met het gesprek meeschuift (zelfde TTL: een andere geeft een 400).
    body.cache_control = markering.cache_control;
  }
  return body;
}

/**
 * Voor providers zonder cache: één system-bericht vooraan, in dezelfde volgorde als de
 * Anthropic-body: `systemVast`, dan de tekst-system-berichten uit `messages`, dan
 * `systemVariabel`. Zonder die opties blijven de berichten ongewijzigd.
 *
 * Tot 0.48.1 kwam er een tweede system-bericht vóór de bestaande, met het variabele deel
 * eerst. Gemini las daarvan enkel het laatste: Eendje gaf het vaste deel als system-bericht
 * en de onderwerpenlijst als `systemVariabel`, en het model zag die lijst van 22 nov tot
 * 1 dec 2026 niet.
 */
export function metSysteemDelen(
  messages: unknown[],
  opties: { systemVast?: string; systemVariabel?: string },
): unknown[] {
  if (!opties.systemVast && !opties.systemVariabel) return messages;
  const isTekstSysteem = (m: unknown) =>
    !!m && typeof m === "object" &&
    (m as { role?: unknown }).role === "system" &&
    typeof (m as { content?: unknown }).content === "string";
  const systeem = messages.filter(isTekstSysteem).map((m) =>
    (m as { content: string }).content
  );
  const rest = messages.filter((m) => !isTekstSysteem(m));
  const tekst = [opties.systemVast, ...systeem, opties.systemVariabel]
    .filter((t) => !!t).join("\n\n");
  return tekst ? [{ role: "system", content: tekst }, ...rest] : rest;
}

/** Een Messages API-antwoord in de vorm die `callAi` verder verwerkt. */
function leesAnthropicAntwoord(data: Blok): {
  content: string;
  // deno-lint-ignore no-explicit-any
  toolCalls?: any[];
  finishReason?: string;
  usage?: AiVerbruik;
} {
  const blokken: Blok[] = Array.isArray(data.content) ? data.content : [];
  const content = blokken
    .filter((b) => b.type === "text")
    .map((b) => String(b.text ?? ""))
    .join("");
  const toolCalls = blokken
    .filter((b) => b.type === "tool_use")
    .map((b) => ({
      id: b.id,
      type: "function",
      function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
    }));
  const reden: Record<string, string> = {
    end_turn: "stop",
    stop_sequence: "stop",
    max_tokens: "length",
    tool_use: "tool_calls",
  };
  const stop = String(data.stop_reason ?? "");
  const u = data.usage as Blok | undefined;
  return {
    content,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    // `refusal` blijft `refusal`: dan is er geen tekst en valt de keten door.
    finishReason: reden[stop] ?? (stop || undefined),
    usage: u
      ? {
        ...u,
        prompt_tokens: Number(u.input_tokens ?? 0),
        completion_tokens: Number(u.output_tokens ?? 0),
      }
      : undefined,
  };
}

/** `max_tokens` en `temperature`, maar enkel wat de aanroeper echt opgaf. */
function limieten(
  maxTokens?: number,
  temperature?: number,
): Record<string, number> {
  const uit: Record<string, number> = {};
  if (maxTokens !== undefined) uit.max_tokens = maxTokens;
  if (temperature !== undefined) uit.temperature = temperature;
  return uit;
}

/**
 * Maakt van elke gegooide waarde een leesbare tekst, nooit `[object Object]`.
 * - Een `Error` geeft zijn `message`.
 * - Een object met `message`, `code`, `details` of `hint` (zoals een PostgREST-fout
 *   van supabase-js) geeft die velden, gescheiden door ` | `.
 * - Een ander object geeft enkel zijn soort, niet zijn inhoud: die kan
 *   gebruikersgegevens bevatten en hoort niet ongevraagd in een log.
 */
export function foutTekst(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (err && typeof err === "object") {
    const o = err as Record<string, unknown>;
    const delen = ["message", "code", "details", "hint"]
      .map((k) => o[k])
      .filter((v) =>
        (typeof v === "string" && v !== "") || typeof v === "number"
      )
      .map(String);
    if (delen.length > 0) return delen.join(" | ");
    const soort = (o.constructor as { name?: string } | undefined)?.name;
    return `onbekende fout (${soort || "object"})`;
  }
  return String(err);
}

/** Zit er een beeld in een system- of assistant-bericht? DeepSeek weigert dat met een 400. */
export function heeftBeeldInSysteem(messages: unknown[]): boolean {
  return messages.some((m) => {
    if (!m || typeof m !== "object") return false;
    const { role, content } = m as { role?: unknown; content?: unknown };
    if (role === "user" || !Array.isArray(content)) return false;
    return content.some((deel) =>
      !!deel && typeof deel === "object" &&
      (deel as { type?: unknown }).type === "image_url"
    );
  });
}

/**
 * Leest een omgevingsvariabele, runtime-neutraal: eerst `Deno.env` (Deno, Supabase edge
 * functions), dan `process.env` (Node, Cloudflare Workers met `nodejs_compat`). Ontbreekt
 * de runtime of de leesrechten, dan `undefined`. Een lege waarde telt als geen waarde.
 */
function leesEnv(naam: string): string | undefined {
  const g = globalThis as {
    Deno?: { env?: { get(n: string): string | undefined } };
    process?: { env?: Record<string, string | undefined> };
  };
  try {
    const waarde = g.Deno?.env?.get(naam);
    if (waarde) return waarde;
  } catch {
    // Deno zonder --allow-env: probeer process.env, anders niets.
  }
  try {
    return g.process?.env?.[naam] || undefined;
  } catch {
    return undefined;
  }
}

/**
 * De AI-sleutels uit de omgeving (`GEMINI_API_KEY`, `LOVABLE_API_KEY`, `DEEPSEEK_API_KEY`,
 * `ANTHROPIC_API_KEY`, `META_MODEL_API_KEY`, `HOLIE_SCW_SECRET_KEY`), zowel in Deno als in Workers en Node.
 * `callAi`, `transcribeerAudio` en `genereerBeeld` lezen ze sinds 0.16.0 zelf zo; deze
 * functie is er voor wie vooraf wil toetsen of er een sleutel is (zie `heeftAiSleutel`).
 */
export function aiSleutels(): Partial<Record<AiProvider, string>> {
  const uit: Partial<Record<AiProvider, string>> = {};
  for (const naam of Object.keys(SLEUTEL_VAR) as AiProvider[]) {
    const waarde = leesEnv(SLEUTEL_VAR[naam]);
    if (waarde) uit[naam] = waarde;
  }
  return uit;
}

/** Wat `callAi` technisch kan aanspreken (chat-completions of Messages). */
const CHAT_PROVIDERS: readonly AiProvider[] = [
  "anthropic",
  "deepseek",
  "gemini",
  "lovable",
  "meta",
  "scaleway",
];

/**
 * Wat een chatprovider NIET doet, omdat het niet nagemeten is: function calling van Muse. Beeld-in
 * van Muse en van Scaleway (V4.1 Flash) is gemeten op 26-12-2026. Pas aan na een meting.
 */
const NIET_VOOR: Partial<Record<AiProvider, readonly AiType[]>> = {
  meta: ["tools"],
};
const kanType = (p: AiProvider, type: AiType) => !NIET_VOOR[p]?.includes(type);

/** De providers van de standaardketen van `callAi`. */
export const TEKST_PROVIDERS: AiProvider[] = [
  "anthropic",
  "gemini",
  "lovable",
  "deepseek",
  "meta",
  "scaleway",
];

/**
 * Is er minstens één sleutel voor een van `providers` (standaard de tekstketen, sinds 0.33.0
 * mét `meta`)? Zonder `sleutels` leest ze de omgeving via `aiSleutels()`.
 */
export function heeftAiSleutel(
  sleutels: Partial<Record<AiProvider, string>> = aiSleutels(),
  providers: readonly AiProvider[] = TEKST_PROVIDERS,
): boolean {
  return providers.some((p) => !!sleutels[p]);
}

function leesSleutel(
  naam: AiProvider,
  opties: { sleutels?: Partial<Record<AiProvider, string>> },
): string | undefined {
  return opties.sleutels?.[naam] || leesEnv(SLEUTEL_VAR[naam]);
}

// ---------------------------------------------------------------------------
// Beleid (sinds 0.22.0): zie `beleid.ts` voor de regels en de rangorde.
// ---------------------------------------------------------------------------

/** Wat elke AI-functie extra aanvaardt om onder het beleid te lopen. */
export interface BeleidOpties {
  /**
   * Projectnaam in het beleid, bv. "foodie". Anders `stelAiBeleidIn({ project })` of de
   * omgevingsvariabele `HOLIE_AI_PROJECT`. Zonder project loopt de aanroep NIET onder beleid
   * (gedrag van vóór 0.22.0) en verschijnt er eenmaal een waarschuwing.
   */
  project?: string;
  /** Soort gegevens in deze aanroep. Zonder: de projectstandaard uit het beleid. */
  gegevens?: Gegevens;
  /** Verwerkerscontext, bv. "roundbook". Zonder: de projectstandaard. */
  context?: string;
  /** Bewust vaste keten: buiten voorrang, maar NIET buiten de uitsluitingen. */
  vast?: boolean;
  /** Type aansturing; `callAi` leidt het anders af (tools, beeld-in of tekst). */
  type?: AiType;
  /** Providers waarvoor de gebruiker toestemming gaf (`toestemming_vereist`). */
  toestemming?: readonly string[];
}

interface Instelling {
  project?: string;
  momentopname?: AiBeleid;
  /** Beleidsadres; `false` = niet ophalen (enkel momentopname). */
  url?: string | false;
  publiekeSleutel?: string;
  /** Verbruiksadres; `false` = niets melden (sinds 0.26.0). */
  verbruik?: string | false;
}
let ingesteld: Instelling = {};
let gewaarschuwdZonderBeleid = false;

/** Zo lang geldt een opgehaald beleid als vers. */
export const BELEID_VERS_MS = 5 * 60 * 1000;
/** Ouder dan dit wordt een opgehaald beleid niet meer gebruikt (panel #5). */
export const BELEID_MAX_MS = 24 * 60 * 60 * 1000;
/** Harde timeout op het ophalen: een trage Worker mag geen aanroep ophouden. */
export const BELEID_TIMEOUT_MS = 600;
/** Na een mislukte ophaling zo lang niet opnieuw wachten op het adres. */
const BELEID_PAUZE_MS = 60 * 1000;

let opgehaald: { beleid: AiBeleid; tijd: number } | undefined;
let bezig: Promise<void> | undefined;
let laatstMislukt = 0;

/**
 * Zet een project onder beleid. Roep dit eenmaal op in de gedeelde AI-laag van het project:
 *
 * ```ts
 * import { AI_BELEID } from "jsr:@holie/tools@^0.23/ai-beleid";
 * stelAiBeleidIn({ project: "foodie", momentopname: AI_BELEID });
 * ```
 *
 * Het beleid komt van het ondertekende adres (`BELEID_URL`, of `HOLIE_AI_BELEID_URL`), met
 * een harde timeout. Lukt dat niet, dan de momentopname (panel #5); zonder momentopname het
 * strenge `NOODBELEID` uit het pakket. `url: false` (of `HOLIE_AI_BELEID_URL=uit`) haalt
 * niets op.
 *
 * Sinds 0.26.0 meldt het pakket ook het verbruik (zie `meldAiVerbruik`) aan
 * `VERBRUIK_URL`; `verbruik: false` (of `HOLIE_AI_VERBRUIK_URL=uit`) zet dat uit.
 */
export function stelAiBeleidIn(
  opties: {
    project?: string;
    momentopname?: unknown;
    url?: string | false;
    publiekeSleutel?: string;
    verbruik?: string | false;
  },
): void {
  ingesteld = {
    project: opties.project,
    momentopname: opties.momentopname === undefined
      ? undefined
      : valideerBeleid(opties.momentopname),
    url: opties.url,
    publiekeSleutel: opties.publiekeSleutel,
    verbruik: opties.verbruik,
  };
  opgehaald = undefined;
  bezig = undefined;
  laatstMislukt = 0;
}

/** Het project waaronder deze omgeving draait, of `undefined` (niet onder beleid). */
export function aiProject(opties?: BeleidOpties): string | undefined {
  return opties?.project ?? ingesteld.project ?? leesEnv("HOLIE_AI_PROJECT");
}

function beleidsadres(): string | undefined {
  if (ingesteld.url === false) return undefined;
  if (ingesteld.url) return ingesteld.url;
  const env = leesEnv("HOLIE_AI_BELEID_URL");
  if (env === "uit") return undefined;
  return env || BELEID_URL;
}

async function haalBeleid(url: string, project: string): Promise<void> {
  const adres = `${url}${url.includes("?") ? "&" : "?"}project=${
    encodeURIComponent(project)
  }&v=${PAKKET_VERSIE}`;
  const r = await fetch(adres, {
    signal: AbortSignal.timeout(BELEID_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`beleidsadres gaf ${r.status}`);
  const beleid = await controleerEnvelop(
    await r.json(),
    ingesteld.publiekeSleutel ?? BELEID_PUBLIEKE_SLEUTEL,
  );
  const minimum = Math.max(
    ingesteld.momentopname?.volgnummer ?? 0,
    opgehaald?.beleid.volgnummer ?? 0,
  );
  if (beleid.volgnummer < minimum) {
    throw new Error(
      `beleidsadres geeft volgnummer ${beleid.volgnummer}, ouder dan ${minimum}`,
    );
  }
  opgehaald = { beleid, tijd: Date.now() };
}

function ververs(url: string, project: string): Promise<void> {
  bezig ??= haalBeleid(url, project).catch((e) => {
    laatstMislukt = Date.now();
    console.warn(`[ai] beleid niet opgehaald: ${foutTekst(e)}`);
  }).finally(() => {
    bezig = undefined;
  });
  return bezig;
}

function terugval(): { beleid: AiBeleid; bron: string } {
  if (ingesteld.momentopname) {
    return { beleid: ingesteld.momentopname, bron: "momentopname" };
  }
  return { beleid: NOODBELEID, bron: "noodbeleid" };
}

/**
 * Het beleid dat nu geldt voor `project`: vers opgehaald (< 5 min), verouderd maar bruikbaar
 * (< 24 u, wordt op de achtergrond ververst), anders de momentopname of het noodbeleid.
 * Een nieuwere momentopname wint van een ouder opgehaald bestand.
 */
export async function huidigAiBeleid(
  project?: string,
): Promise<{ beleid: AiBeleid; bron: string }> {
  const url = beleidsadres();
  const p = project ?? aiProject();
  if (!url || !p) return terugval();
  const nu = Date.now();
  const kies = (bron: string) => {
    const snap = ingesteld.momentopname;
    if (
      opgehaald && (!snap || opgehaald.beleid.volgnummer >= snap.volgnummer)
    ) return { beleid: opgehaald.beleid, bron };
    return terugval();
  };
  const leeftijd = opgehaald ? nu - opgehaald.tijd : Infinity;
  if (leeftijd < BELEID_VERS_MS) return kies("beleidsadres");
  if (leeftijd < BELEID_MAX_MS) {
    if (nu - laatstMislukt > BELEID_PAUZE_MS) void ververs(url, p);
    return kies("beleidsadres (wordt ververst)");
  }
  if (nu - laatstMislukt > BELEID_PAUZE_MS) {
    await ververs(url, p);
    if (opgehaald) return kies("beleidsadres");
  }
  return terugval();
}

/** Voor diagnose: waar het beleid nu vandaan komt en welk volgnummer. */
export function aiBeleidStatus(): {
  project?: string;
  pakket: string;
  momentopname?: number;
  opgehaald?: { volgnummer: number; leeftijdMs: number };
  adres?: string;
} {
  return {
    project: aiProject(),
    pakket: PAKKET_VERSIE,
    momentopname: ingesteld.momentopname?.volgnummer,
    opgehaald: opgehaald
      ? {
        volgnummer: opgehaald.beleid.volgnummer,
        leeftijdMs: Date.now() - opgehaald.tijd,
      }
      : undefined,
    adres: beleidsadres(),
  };
}

/** Het beleid liet geen provider over. Ook een `AiOnbeschikbaar`, met `status` 0. */
export class AiBeleidFout extends AiOnbeschikbaar {
  readonly stap: KeuzeStap;
  readonly stappen: StapVerslag[];
  constructor(fout: BeleidLeeg) {
    super(fout.message, 0);
    this.name = "AiBeleidFout";
    this.stap = fout.stap;
    this.stappen = fout.stappen;
  }
}

/** Hoe lang een provider overgeslagen wordt nadat hij "tegoed op" meldde. */
export const TEGOED_OP_MS = 10 * 60 * 1000;
const tegoedOpTot = new Map<string, number>();
const cacheSleutel = (provider: string, sleutel: string) =>
  `${provider}:${sleutel.slice(-8)}`;

/**
 * Zegt een foutantwoord dat het tegoed op is (of de rekening geblokt)? 400/401/402 met
 * "credit" of "balance" in de tekst: Anthropic geeft 400 "credit balance is too low",
 * DeepSeek 402 "Insufficient Balance", en Anthropic 400 "You have reached your specified API
 * usage limits" als de eigen maandlimiet bereikt is (18-11-2026).
 */
export function isTegoedFout(status: number, tekst: string): boolean {
  return [400, 401, 402].includes(status) &&
    /credit|balance|usage limit/i.test(tekst);
}

function markeerTegoedOp(provider: string, sleutel: string, nu = Date.now()) {
  tegoedOpTot.set(cacheSleutel(provider, sleutel), nu + TEGOED_OP_MS);
}

function isTegoedOp(provider: string, sleutel: string | undefined): boolean {
  if (!sleutel) return false;
  const k = cacheSleutel(provider, sleutel);
  const tot = tegoedOpTot.get(k);
  if (tot === undefined) return false;
  if (Date.now() > tot) {
    tegoedOpTot.delete(k);
    return false;
  }
  return true;
}

/** Leegt de negatieve cache. Voor tests, of na het opladen van een tegoed. */
export function wisTegoedCache(): void {
  tegoedOpTot.clear();
}

interface Keuze {
  volgorde: AiProvider[];
  uitslag?: KeuzeUitslag;
}

/**
 * De volgorde die het beleid kiest, zonder iets aan te roepen. Voor code die zelf over
 * providers loopt (een eigen lus met `volgorde: [provider]`, of een provider die dit pakket
 * niet aanspreekt, zoals Mistral):
 *
 * ```ts
 * const { volgorde } = await kiesAiVolgorde("tekst", {
 *   volgorde: ["anthropic", "deepseek", "gemini", "lovable", "mistral"],
 *   pakket: ["anthropic", "deepseek", "gemini", "lovable", "mistral"],
 *   heeftSleutel: (p) => p === "mistral" ? !!Deno.env.get("MISTRAL_API_KEY") : undefined,
 * });
 * ```
 *
 * Zonder project (niet onder beleid): de opgegeven volgorde, zonder providers zonder
 * sleutel of met een opgebruikt tegoed. Gooit een `AiBeleidFout` als er niets overblijft.
 */
export async function kiesAiVolgorde(
  type: AiType,
  opties: BeleidOpties & {
    label?: string;
    /** Kandidaten en hun basisvolgorde; zonder opgave de basis uit het beleid. */
    volgorde?: readonly string[];
    /** Wat de aanroeper zelf kan aanspreken. Standaard wat dit pakket voor het type kan. */
    pakket?: readonly string[];
    sleutels?: Partial<Record<AiProvider, string>>;
    /** Eigen sleuteltoets; `undefined` = de gewone (omgeving of `sleutels`). */
    heeftSleutel?: (provider: string) => boolean | undefined;
  },
): Promise<{ volgorde: string[]; uitslag?: KeuzeUitslag }> {
  const standaardPakket: Record<string, readonly AiProvider[]> = {
    tekst: CHAT_PROVIDERS,
    tools: CHAT_PROVIDERS.filter((p) => kanType(p, "tools")),
    "beeld-in": CHAT_PROVIDERS.filter((p) => kanType(p, "beeld-in")),
    "audio-in": AUDIO_PROVIDERS,
    "beeld-uit": BEELD_PROVIDERS,
  };
  const pakket = opties.pakket ?? standaardPakket[type] ?? [];
  const sleutelVan = (p: string) => {
    const eigen = opties.heeftSleutel?.(p);
    if (eigen !== undefined) return eigen;
    return p in SLEUTEL_VAR && !!leesSleutel(p as AiProvider, opties);
  };
  const tegoed = (p: string) =>
    p in SLEUTEL_VAR && isTegoedOp(p, leesSleutel(p as AiProvider, opties));
  const project = aiProject(opties);
  const label = opties.label ?? "kiesAiVolgorde";
  if (!project) {
    const volgorde = (opties.volgorde ?? pakket).filter((p) =>
      sleutelVan(p) && !tegoed(p)
    );
    return { volgorde };
  }
  const { beleid, bron } = await huidigAiBeleid(project);
  try {
    const uitslag = kiesProviders(beleid, {
      type,
      project,
      gegevens: opties.gegevens,
      context: opties.context,
      vast: opties.vast,
      volgorde: opties.volgorde,
      toestemming: opties.toestemming,
      pakket,
      heeftSleutel: sleutelVan,
      tegoedOp: tegoed,
    });
    for (const w of uitslag.waarschuwingen) {
      console.warn(`[ai:${label}] beleid (${bron}): ${w}`);
    }
    return { volgorde: uitslag.volgorde, uitslag };
  } catch (e) {
    if (e instanceof BeleidLeeg) throw new AiBeleidFout(e);
    throw e;
  }
}

/**
 * Laatste dag waarop Lovable in de ketens zit (Peter, 7-11-2026). Veel sites zijn van
 * Lovable weg en kosten daar geen credits meer, dus de gateway mag tot dan terug als
 * betalende terugval, na Claude en de gratis Gemini. Na deze datum telt Lovable als
 * "geen sleutel" en wordt hij overal overgeslagen, zonder dat een app moet wijzigen.
 * Peter herevalueert de volgorde op 10-02-2027 (Todoist).
 */
export const LOVABLE_ACTIEF_TOT = "2027-02-13";

/** Is de Lovable-gateway nog toegelaten? Tot en met `LOVABLE_ACTIEF_TOT` (Brussel). */
export function lovableActief(nu: Date = new Date()): boolean {
  return nu.getTime() <= Date.parse(`${LOVABLE_ACTIEF_TOT}T23:59:59+01:00`);
}

/**
 * De providerlijst voor één aanroep. Onder beleid volgens `kiesProviders`; zonder project de
 * oude werking (volgorde, zonder sleutel overslaan), maar met de negatieve cache.
 */
async function kiesVoorAanroep(
  label: string,
  type: AiType,
  opties: BeleidOpties & {
    volgorde?: AiProvider[];
    sleutels?: Partial<Record<AiProvider, string>>;
  },
  standaard: readonly AiProvider[],
  pakket: readonly AiProvider[],
): Promise<Keuze> {
  const sleutelVan = (p: string) =>
    p === "lovable" && !lovableActief()
      ? undefined
      : leesSleutel(p as AiProvider, opties);
  const project = aiProject(opties);
  if (!project) {
    if (!gewaarschuwdZonderBeleid) {
      gewaarschuwdZonderBeleid = true;
      console.warn(
        `[ai:${label}] NIET ONDER BELEID: geen project (stelAiBeleidIn of HOLIE_AI_PROJECT)`,
      );
    }
    const metSleutel = (opties.volgorde ?? standaard).filter((p) =>
      sleutelVan(p)
    );
    const volgorde = metSleutel.filter((p) => !isTegoedOp(p, sleutelVan(p)));
    if (metSleutel.length > 0 && volgorde.length === 0) {
      throw new AiBeleidFout(
        new BeleidLeeg("tegoed op", [{
          stap: "tegoed op",
          over: [],
          weg: metSleutel.map((p) => ({
            provider: p,
            reden: "tegoed op of geblokkeerd (negatieve cache)",
          })),
        }], type),
      );
    }
    return { volgorde };
  }
  const { beleid, bron } = await huidigAiBeleid(project);
  try {
    const uitslag = kiesProviders(beleid, {
      type,
      project,
      gegevens: opties.gegevens,
      context: opties.context,
      vast: opties.vast,
      volgorde: opties.volgorde,
      toestemming: opties.toestemming,
      pakket,
      heeftSleutel: (p) => !!sleutelVan(p),
      tegoedOp: (p) => isTegoedOp(p, sleutelVan(p)),
    });
    for (const w of uitslag.waarschuwingen) {
      console.warn(`[ai:${label}] beleid (${bron}): ${w}`);
    }
    return { volgorde: uitslag.volgorde as AiProvider[], uitslag };
  } catch (e) {
    if (e instanceof BeleidLeeg) {
      console.warn(`[ai:${label}] beleid (${bron}): ${e.message}`);
      throw new AiBeleidFout(e);
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Verbruik melden (sinds 0.26.0): ontwerp §7, fase D van het AI-beleid.
// ---------------------------------------------------------------------------

/** Waar het verbruik heen gaat: de beleids-Worker telt het per dag op (D1). */
export const VERBRUIK_URL = "https://beleid.holie.be/verbruik";
/** Zo lang verzamelt een proces meldingen voor het ze in één POST verstuurt. */
export const VERBRUIK_BUNDEL_MS = 500;
/** Harde timeout op de POST: een trage Worker mag niemand ophouden. */
export const VERBRUIK_TIMEOUT_MS = 2000;
/** Grenzen per regel van de Worker (`VERBRUIK_MAX_AANROEPEN_REGEL`, `VERBRUIK_MAX_USD_REGEL`). */
const VERBRUIK_REGEL_MAX_AANROEPEN = 10_000;
const VERBRUIK_REGEL_MAX_USD = 50;
/** Zoveel regels hoogstens per POST (de Worker weigert meer). */
const VERBRUIK_MAX_REGELS = 50;

/** Eén regel van de dagteller: per dag (Europe/Brussels), project, provider en type. */
export interface VerbruikRegel {
  /** `YYYY-MM-DD` in Europe/Brussels. */
  dag: string;
  project: string;
  /** Technische sleutel (`anthropic`, `deepseek`, ...); `geen` als de aanroep faalde. */
  provider: string;
  type: string;
  aanroepen: number;
  /** Geschat met `schatUsd`; een onbekend model telt als 0. */
  usd: number;
  /** Aanroepen die niet bij de eerste provider van de keten uitkwamen. */
  terugval: number;
  /** Aanroepen zonder expliciete `gegevens` (de projectstandaard gold). */
  zonder_label: number;
  /** Aanroepen die uiteindelijk faalden. */
  fouten: number;
  /**
   * Providers die faalden (sinds 0.33.0): samengevoegd per provider en soort, met het aantal
   * en de laatste status. Ontbreekt als er geen storing was.
   */
  storingen?: {
    provider: string;
    soort: "tegoed" | "fout";
    status: number;
    aantal: number;
  }[];
  /**
   * Cache en batch (sinds 0.34.0). Alleen aanwezig als er iets te melden valt; de Worker slaat
   * ze op in `verbruik_extra`. `cache_*`: tokens gelezen en geschreven (5 minuten en 1 uur);
   * `batch_aanroepen`: via de Batch API (tegen het halve tarief, al in `usd`); `batch_gewist`:
   * batches waarvan het resultaat met DELETE gewist is; `batch_wis_mislukt`: DELETE mislukt.
   */
  cache_lees?: number;
  cache_schrijf_5m?: number;
  cache_schrijf_1u?: number;
  batch_aanroepen?: number;
  batch_gewist?: number;
  batch_wis_mislukt?: number;
  /**
   * Bediende modellen (sinds 0.47.0, optioneel): wat de provider zegt te hebben bediend
   * (`response.model` / `modelVersion`), met DeepSeek `system_fingerprint`, per aantal aanroepen.
   * Hoogstens 5 per regel. De beleids-Worker negeert dit veld tot hij het opslaat.
   */
  modellen?: { model: string; fingerprint?: string; aantal: number }[];
}

/** De extra tellers van een regel (sinds 0.34.0). */
const EXTRA_VELDEN = [
  "cache_lees",
  "cache_schrijf_5m",
  "cache_schrijf_1u",
  "batch_aanroepen",
  "batch_gewist",
  "batch_wis_mislukt",
] as const;

const wachtrij = new Map<string, VerbruikRegel>();
let verbruikTimer: ReturnType<typeof setTimeout> | undefined;
let verbruikKlaar: (() => void) | undefined;
let verbruikMicro = false;
/** Verzendingen die nog lopen: `aiVerbruikVersturen` wacht erop (0.27.1). */
const lopend = new Set<Promise<void>>();

/** `YYYY-MM-DD` in Europe/Brussels. */
export function brusselseDag(d: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Brussels",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/**
 * Het verbruiksadres, of `undefined` (niets melden). Volgorde: `stelAiBeleidIn({ verbruik })`,
 * dan `HOLIE_AI_VERBRUIK_URL` (`uit` = niets), dan `VERBRUIK_URL` maar ENKEL als het beleid van
 * het standaardadres komt. Staat het beleidsadres uit (`HOLIE_AI_BELEID_URL=uit`, tests) of op
 * een eigen adres, dan meldt het pakket niets: zo gaat er nooit een POST uit een test.
 */
function verbruiksadres(): string | undefined {
  if (ingesteld.verbruik === false) return undefined;
  if (typeof ingesteld.verbruik === "string") return ingesteld.verbruik;
  const env = leesEnv("HOLIE_AI_VERBRUIK_URL");
  if (env === "uit") return undefined;
  if (env) return env;
  return beleidsadres() === BELEID_URL ? VERBRUIK_URL : undefined;
}

/** Wat een aanroep meldt. */
export interface VerbruikMelding {
  /** Standaard het project van `stelAiBeleidIn` of `HOLIE_AI_PROJECT`. Zonder project: niets. */
  project?: string;
  provider: string;
  type: AiType | string;
  usd?: number;
  terugval?: boolean;
  /** Gaf de aanroep zelf `gegevens` mee? */
  label?: boolean;
  /** Faalde de aanroep? */
  fout?: boolean;
  /** Providers die tijdens deze aanroep faalden (sinds 0.33.0), ook als een andere slaagde. */
  storingen?: { provider: string; soort: "tegoed" | "fout"; status?: number }[];
  /** Cache-tokens van deze aanroep (sinds 0.34.0), uit `cacheTokens(usage)`. */
  cache?: { lees: number; schrijf5m: number; schrijf1u: number };
  /** Het bediende model (`response.model`; sinds 0.47.0). */
  model?: string;
  /** DeepSeek `system_fingerprint` (sinds 0.47.0). */
  systemFingerprint?: string;
  /** Liep via de Batch API: `usd` is dan al het halve tarief (sinds 0.34.0). */
  batch?: boolean;
  /** Stand van de DELETE op de batch: `gewist`, `mislukt` of weggelaten. */
  batchWissen?: "gewist" | "mislukt";
}

/**
 * Meldt één aanroep aan de dagteller. Gebundeld en fire-and-forget: de melding gaat in een
 * wachtrij, één POST per proces of verzoek volgt na `VERBRUIK_BUNDEL_MS` (met
 * `EdgeRuntime.waitUntil` in Supabase edge functions; in een Cloudflare Worker meteen, of geef
 * `aiVerbruikVersturen()` aan `ctx.waitUntil`). Gooit nooit en wacht nergens op.
 *
 * `callAi`, `transcribeerAudio` en `genereerBeeld` melden zelf. Gebruik dit enkel voor een
 * provider die het pakket niet aanspreekt (bv. Mistral in een eigen lus).
 */
export function meldAiVerbruik(melding: VerbruikMelding): void {
  try {
    const project = melding.project ?? aiProject();
    if (!project) return;
    const url = verbruiksadres();
    if (!url) return;
    const dag = brusselseDag();
    const provider = String(melding.provider || "geen").replace(/-vision$/, "");
    const type = String(melding.type || "tekst");
    const basisSleutel = `${dag}|${project}|${provider}|${type}`;
    const usd = Number(melding.usd ?? 0);
    const bedrag = Number.isFinite(usd) && usd > 0 ? usd : 0;
    // De Worker weigert een regel boven 10.000 aanroepen of USD 50 (en dan de hele POST):
    // een volle regel blijft staan en de melding opent een nieuwe regel (zelfde sleutel + volgnummer).
    let sleutel = basisSleutel;
    for (let n = 1;; n++) {
      const bestaand = wachtrij.get(sleutel);
      if (
        !bestaand ||
        (bestaand.aanroepen + 1 <= VERBRUIK_REGEL_MAX_AANROEPEN &&
          bestaand.usd + bedrag <= VERBRUIK_REGEL_MAX_USD)
      ) break;
      sleutel = `${basisSleutel}#${n}`;
    }
    const regel = wachtrij.get(sleutel) ?? {
      dag,
      project,
      provider,
      type,
      aanroepen: 0,
      usd: 0,
      terugval: 0,
      zonder_label: 0,
      fouten: 0,
    };
    regel.aanroepen += 1;
    regel.usd += bedrag;
    if (melding.terugval) regel.terugval += 1;
    if (!melding.label) regel.zonder_label += 1;
    if (melding.fout) regel.fouten += 1;
    const tel = (veld: typeof EXTRA_VELDEN[number], n: number) => {
      if (Number.isFinite(n) && n > 0) regel[veld] = (regel[veld] ?? 0) + n;
    };
    tel("cache_lees", Math.round(melding.cache?.lees ?? 0));
    tel("cache_schrijf_5m", Math.round(melding.cache?.schrijf5m ?? 0));
    tel("cache_schrijf_1u", Math.round(melding.cache?.schrijf1u ?? 0));
    if (melding.batch) tel("batch_aanroepen", 1);
    if (melding.batchWissen === "gewist") tel("batch_gewist", 1);
    if (melding.batchWissen === "mislukt") tel("batch_wis_mislukt", 1);
    const bediend = typeof melding.model === "string"
      ? melding.model.slice(0, 80)
      : "";
    if (bediend) {
      const fp = typeof melding.systemFingerprint === "string" &&
          melding.systemFingerprint
        ? melding.systemFingerprint.slice(0, 80)
        : undefined;
      const lijst = regel.modellen ??= [];
      const gevonden = lijst.find((x) =>
        x.model === bediend && x.fingerprint === fp
      );
      if (gevonden) gevonden.aantal += 1;
      else if (lijst.length < 5) {
        lijst.push({
          model: bediend,
          ...(fp ? { fingerprint: fp } : {}),
          aantal: 1,
        });
      }
    }
    for (const st of melding.storingen ?? []) {
      const sp = String(st.provider || "geen").replace(/-vision$/, "");
      const soort = st.soort === "tegoed" ? "tegoed" : "fout";
      const lijst = regel.storingen ??= [];
      const bestaand = lijst.find((x) =>
        x.provider === sp && x.soort === soort
      );
      const status = Number.isInteger(st.status) ? st.status as number : 0;
      if (bestaand) {
        bestaand.aantal += 1;
        bestaand.status = status;
      } else lijst.push({ provider: sp, soort, status, aantal: 1 });
    }
    wachtrij.set(sleutel, regel);
    planVerbruik(url);
  } catch {
    // stil: verbruik melden mag nooit een aanroep laten falen
  }
}

function planVerbruik(url: string): void {
  const g = globalThis as {
    EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void };
    navigator?: { userAgent?: string };
  };
  const wacht = (p: Promise<void>) => {
    try {
      g.EdgeRuntime?.waitUntil?.(p);
    } catch {
      // geen waitUntil: de timer of microtaak volstaat
    }
  };
  if (g.navigator?.userAgent === "Cloudflare-Workers") {
    // Een Worker laat geen timers lopen na het antwoord: meteen versturen.
    if (verbruikMicro) return;
    verbruikMicro = true;
    wacht(
      Promise.resolve().then(() => {
        verbruikMicro = false;
        return verstuur(url);
      }).catch(() => {}),
    );
    return;
  }
  if (verbruikTimer !== undefined) return;
  const klaar = new Promise<void>((r) => {
    verbruikKlaar = r;
  });
  verbruikTimer = setTimeout(() => {
    verbruikTimer = undefined;
    const r = verbruikKlaar;
    verbruikKlaar = undefined;
    verstuur(url).finally(() => r?.());
  }, VERBRUIK_BUNDEL_MS);
  wacht(klaar);
}

/** Start een verzending en onthoudt ze tot ze klaar is. Gooit nooit. */
function verstuur(url: string): Promise<void> {
  const p = verstuurVerbruik(url).catch(() => {});
  lopend.add(p);
  p.finally(() => lopend.delete(p));
  return p;
}

async function verstuurVerbruik(url: string): Promise<void> {
  while (wachtrij.size > 0) {
    const regels: VerbruikRegel[] = [];
    for (const [k, r] of wachtrij) {
      regels.push({
        ...r,
        usd: Math.round(r.usd * 1e6) / 1e6,
        ...(r.storingen?.length
          ? { storingen: r.storingen.map((x) => ({ ...x })) }
          : {}),
        ...(r.modellen?.length
          ? { modellen: r.modellen.map((x) => ({ ...x })) }
          : {}),
      });
      wachtrij.delete(k);
      if (regels.length >= VERBRUIK_MAX_REGELS) break;
    }
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ v: PAKKET_VERSIE, regels }),
        signal: AbortSignal.timeout(VERBRUIK_TIMEOUT_MS),
      });
      await r.body?.cancel().catch(() => {});
    } catch {
      // stil: liever een gat in de teller dan een trage of falende aanroep
    }
  }
}

/**
 * Verstuurt wat nog in de wachtrij zit, nu. Voor een Cloudflare Worker
 * (`ctx.waitUntil(aiVerbruikVersturen())`) of een script dat meteen stopt. Gooit nooit.
 */
export async function aiVerbruikVersturen(): Promise<void> {
  if (verbruikTimer !== undefined) {
    clearTimeout(verbruikTimer);
    verbruikTimer = undefined;
  }
  const klaar = verbruikKlaar;
  verbruikKlaar = undefined;
  try {
    const url = verbruiksadres();
    if (url) await verstuur(url);
    else wachtrij.clear();
    // Ook wat al onderweg was (in een Worker vertrekt de POST meteen in een microtaak):
    // zo beschermt `ctx.waitUntil(aiVerbruikVersturen())` die verzending echt.
    await Promise.all([...lopend]);
  } catch {
    // stil
  } finally {
    klaar?.();
  }
}

/** Wat nog niet verstuurd is (voor tests en diagnose). */
export function aiVerbruikWachtrij(): VerbruikRegel[] {
  return [...wachtrij.values()].map((r) => ({
    ...r,
    ...(r.storingen ? { storingen: r.storingen.map((x) => ({ ...x })) } : {}),
    ...(r.modellen ? { modellen: r.modellen.map((x) => ({ ...x })) } : {}),
  }));
}

/** Leegt de wachtrij zonder te versturen (tests). */
export function wisAiVerbruik(): void {
  if (verbruikTimer !== undefined) clearTimeout(verbruikTimer);
  verbruikTimer = undefined;
  verbruikKlaar?.();
  verbruikKlaar = undefined;
  wachtrij.clear();
}

/** De geschatte kost van een poging met `usage` (ook mislukte pogingen kosten geld). */
function kostVan(
  model: string | undefined,
  usage: AiVerbruik | undefined,
  batch = false,
) {
  if (!model || !usage) return 0;
  try {
    return schatUsd(model, usage, { batch }).usd;
  } catch {
    return 0;
  }
}

async function roep(
  hook: AiOpties["bijSucces"],
  poging: AiPoging,
): Promise<void> {
  if (!hook) return;
  try {
    await hook(poging);
  } catch (e) {
    console.warn(
      `[ai:${poging.label}] hook faalde: ${foutTekst(e)}`,
    );
  }
}

function combineerSignalen(
  timeoutMs?: number,
  extern?: AbortSignal,
): AbortSignal | undefined {
  const signalen = [
    timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    extern,
  ]
    .filter((s): s is AbortSignal => !!s);
  if (signalen.length === 0) return undefined;
  return signalen.length === 1 ? signalen[0] : AbortSignal.any(signalen);
}

/**
 * Stuurt de berichten naar de eerste provider die een bruikbaar antwoord geeft.
 *
 * - Een afgekapt antwoord (`finish_reason: "length"`) gaat naar de volgende
 *   provider; is er geen volgende, dan komt het toch terug.
 * - Met `beeld` krijgt DeepSeek het vision-model en wordt hij overgeslagen als
 *   het beeld in een system-bericht zit.
 * - Faalt alles, dan volgt een `AiOnbeschikbaar` met de beschikbare sleutels en
 *   de laatste fout in de melding.
 */
export async function callAi(
  messages: unknown[],
  opties: AiOpties,
): Promise<AiAntwoord> {
  const project = aiProject(opties);
  if (!project || !verbruiksadres()) return await callAiKern(messages, opties);
  // Sinds 0.26.0: elke aanroep meldt één regel aan de dagteller (fire-and-forget).
  const type: AiType = opties.type ??
    (opties.tools ? "tools" : opties.beeld ? "beeld-in" : "tekst");
  let usd = 0;
  const cache = { lees: 0, schrijf5m: 0, schrijf1u: 0 };
  const telCache = (u: AiVerbruik | undefined) => {
    const c = cacheTokens(u);
    cache.lees += c.lees;
    cache.schrijf5m += c.schrijf5m;
    cache.schrijf1u += c.schrijf1u;
  };
  const label = opties.gegevens !== undefined;
  // Providers die faalden (status >= 400 of 0): één keer per provider en soort per aanroep.
  const storingen: NonNullable<VerbruikMelding["storingen"]> = [];
  try {
    const a = await callAiKern(messages, {
      ...opties,
      bijFout: (p) => {
        usd += kostVan(p.model, p.usage);
        telCache(p.usage);
        if ((p.status >= 400 || p.status === 0) && !opties.signal?.aborted) {
          const soort = isTegoedFout(p.status, p.fout ?? "")
            ? "tegoed"
            : "fout";
          const prov = String(p.provider).replace(/-vision$/, "");
          const bestaand = storingen.find((x) =>
            x.provider === prov && x.soort === soort
          );
          if (bestaand) bestaand.status = p.status;
          else storingen.push({ provider: prov, soort, status: p.status });
        }
        return opties.bijFout?.(p);
      },
    });
    meldAiVerbruik({
      project,
      provider: a.provider,
      type: a.type ?? type,
      usd: usd + kostVan(a.model, a.usage),
      terugval: !!a.terugval,
      label,
      cache: (telCache(a.usage), cache),
      ...(a.modelBediend ? { model: a.modelBediend } : {}),
      ...(a.systemFingerprint
        ? { systemFingerprint: a.systemFingerprint }
        : {}),
      ...(storingen.length ? { storingen } : {}),
    });
    return a;
  } catch (e) {
    meldAiVerbruik({
      project,
      provider: "geen",
      type,
      usd,
      label,
      fout: true,
      cache,
      ...(storingen.length ? { storingen } : {}),
    });
    throw e;
  }
}

async function callAiKern(
  messages: unknown[],
  opties: AiOpties,
): Promise<AiAntwoord> {
  const {
    label,
    maxTokens,
    temperature,
    // Sinds 0.19.0 Claude eerst (Peter, 28-10-2026: "claude vooraan zetten in
    // alle ai flows waar hij iets in kan betekenen"), dan DeepSeek (spotgoedkoop,
    // geen dagplafond), dan de GRATIS Gemini-API, dan pas de betalende
    // Lovable-gateway. Peter, 19-09-2026: "gemini mag als backup ook overal
    // tussen deepseek en lovable".
    //
    // ⚠️ Dit is een gedragswijziging voor bestaande aanroepers die GEEN volgorde
    // meegeven: die kregen eerst Lovable. Wie een vaste provider wil, geeft
    // `volgorde` expliciet mee.
    //
    // Claude Haiku 5.5 staat sinds 0.15.0 in de keten (het maandelijkse
    // API-tegoed van Claude Max vervalt anders ongebruikt, Peter 16-10-2026) en
    // sinds 0.19.0 vooraan. Zonder `ANTHROPIC_API_KEY` wordt hij overgeslagen.
    volgorde = TEKST_PROVIDERS,
    pogingen = 1,
  } = opties;

  const type: AiType = opties.type ??
    (opties.tools ? "tools" : opties.beeld ? "beeld-in" : "tekst");
  const keuze = await kiesVoorAanroep(
    label,
    type,
    { ...opties, volgorde: opties.volgorde },
    volgorde,
    CHAT_PROVIDERS.filter((p) => kanType(p, type)),
  );
  // Zonder project filtert kiesVoorAanroep niet op pakket: wie het type niet kan, valt hier weg.
  const beschikbaar = keuze.volgorde.filter((p) => kanType(p, type));
  const beleidVelden = keuze.uitslag
    ? { type, gegevens: keuze.uitslag.gegevens }
    : {};
  let laatsteFout = "";
  let laatsteStatus = 0;

  for (let i = 0; i < beschikbaar.length; i++) {
    const naam = beschikbaar[i];
    const laatste = i === beschikbaar.length - 1;
    const sleutel = leesSleutel(naam, opties)!;
    const terugval = i > 0;

    if (naam === "deepseek" && opties.beeld && heeftBeeldInSysteem(messages)) {
      laatsteFout =
        "DeepSeek vision overgeslagen: beeld zit in een system-bericht";
      console.warn(`[ai:${label}] ${laatsteFout}`);
      continue;
    }

    const model = naam === "gemini"
      ? opties.geminiModel ?? STANDAARD_MODELLEN.gemini
      : naam === "anthropic"
      ? opties.anthropicModel ?? STANDAARD_MODELLEN.anthropic
      : naam === "lovable"
      ? opties.lovableModel ?? STANDAARD_MODELLEN.lovable
      : naam === "meta"
      ? opties.metaModel ?? STANDAARD_MODELLEN.meta
      : naam === "scaleway"
      ? opties.scalewayModel ?? STANDAARD_MODELLEN.scaleway
      : opties.deepseekModel ??
        (opties.beeld
          ? STANDAARD_MODELLEN.deepseekBeeld
          : STANDAARD_MODELLEN.deepseek);
    const provider = naam === "deepseek" && opties.beeld
      ? "deepseek-vision"
      : naam;

    const metTools = !!opties.tools &&
      // DeepSeek, gemini en Lovable aanvaarden OpenAI-vorm function calling;
      // voor gemini nagemeten 19-09-2026 (tool_call terug op HTTP 200).
      // Anthropic krijgt ze vertaald via `bouwAnthropicBody`.
      (opties.toolsVoor ??
        ["deepseek", "gemini", "anthropic", "lovable", "scaleway"])
        .includes(naam);
    const body: Record<string, unknown> = naam === "anthropic"
      ? bouwAnthropicBody({
        model,
        messages,
        maxTokens,
        tools: metTools ? opties.tools : undefined,
        toolChoice: opties.toolChoice,
        responseFormat: opties.responseFormat,
        cacheTtl: opties.cacheTtl,
        systemVast: opties.systemVast,
        systemVariabel: opties.systemVariabel,
        cacheModus: opties.cacheModus,
        denken: opties.anthropicDenken,
      })
      : naam === "deepseek"
      ? bouwDeepseekBody({
        model,
        messages: metSysteemDelen(messages, opties),
        maxTokens,
        temperature,
        denken: opties.deepseekDenken,
      })
      : {
        model,
        messages: metSysteemDelen(messages, opties),
        ...limieten(maxTokens, temperature),
        // Zelfde afspraak als bij DeepSeek zelf: niet meedenken, tenzij gevraagd. Gemeten
        // 26-12-2026: enkel "none" zet het uit ("low" en "minimal" denken gewoon door).
        ...(naam === "scaleway" && !opties.deepseekDenken
          ? { reasoning_effort: "none" }
          : {}),
      };
    if (opties.responseFormat && naam !== "anthropic") {
      body.response_format = opties.responseFormat;
    }
    if (metTools && naam !== "anthropic") {
      body.tools = opties.tools;
      if (opties.toolChoice !== undefined) body.tool_choice = opties.toolChoice;
    }

    for (let poging = 1; poging <= pogingen; poging++) {
      const start = Date.now();
      const basis = { label, provider, model, ...beleidVelden, terugval };
      let herkansing = false;
      try {
        const resp = await fetch(
          naam === "meta" ? META_CHAT_ENDPOINT : ENDPOINT[naam],
          {
            method: "POST",
            headers: naam === "anthropic"
              ? {
                "x-api-key": sleutel,
                "anthropic-version": "2023-06-01",
                "Content-Type": "application/json",
              }
              : {
                Authorization: `Bearer ${sleutel}`,
                "Content-Type": "application/json",
              },
            body: JSON.stringify(body),
            signal: combineerSignalen(opties.timeoutMs, opties.signal),
          },
        );

        if (!resp.ok) {
          const detail = (await resp.text().catch(() => "")).slice(0, 200);
          laatsteFout = `${provider} gaf ${resp.status}`;
          laatsteStatus = resp.status;
          console.warn(`[ai:${label}] ${laatsteFout} ${detail}`);
          if (isTegoedFout(resp.status, detail)) {
            markeerTegoedOp(naam, sleutel);
            console.warn(
              `[ai:${label}] ${naam}: tegoed op, ${
                TEGOED_OP_MS / 60000
              } min overgeslagen`,
            );
          }
          await roep(opties.bijFout, {
            ...basis,
            duurMs: Date.now() - start,
            status: resp.status,
            fout: `${laatsteFout} ${detail}`.trim(),
          });
          if (
            naam === "lovable" &&
            (resp.status === 429 || resp.status === 402) &&
            opties.opQuotum === "throw"
          ) {
            throw new AiQuotumFout(resp.status);
          }
          // Een 429 van de GRATIS route is een opgebruikt dagquotum, niet een
          // tijdelijke drukte: dat is morgen pas over. Herkansen kost enkel tijd,
          // dus meteen door naar de volgende provider.
          herkansing = naam === "gemini" && resp.status === 429
            ? false
            : resp.status >= 500 || resp.status === 429;
        } else {
          const data = await resp.json();
          const keuze = data.choices?.[0];
          const vertaald = naam === "anthropic"
            ? leesAnthropicAntwoord(data)
            : undefined;
          const usage: AiVerbruik | undefined = vertaald
            ? vertaald.usage
            : data.usage;
          const finishReason: string | undefined = vertaald
            ? vertaald.finishReason
            : keuze?.finish_reason;
          const toolCalls = vertaald
            ? vertaald.toolCalls
            : keuze?.message?.tool_calls;
          const content: string = vertaald
            ? vertaald.content
            : keuze?.message?.content || "";
          const bediend = {
            ...(typeof data.model === "string" && data.model
              ? { modelBediend: data.model as string }
              : {}),
            ...(typeof data.system_fingerprint === "string" &&
                data.system_fingerprint
              ? { systemFingerprint: data.system_fingerprint as string }
              : {}),
          };
          const verslag = {
            ...basis,
            duurMs: Date.now() - start,
            status: resp.status,
            finishReason,
            usage,
            ...bediend,
            lengte: content.length,
          };

          if (Array.isArray(toolCalls) && toolCalls.length > 0) {
            await roep(opties.bijSucces, verslag);
            return {
              content,
              toolCall: toolCalls[0],
              toolCalls,
              provider,
              model,
              finishReason,
              usage,
              ...bediend,
              ...beleidVelden,
              terugval,
            };
          }
          if (content && finishReason === "length" && !laatste) {
            laatsteFout = `${provider} afgekapt op max_tokens`;
            console.warn(`[ai:${label}] ${laatsteFout}`);
            await roep(opties.bijFout, { ...verslag, fout: laatsteFout });
            break;
          }
          if (content) {
            if (!opties.aanvaard || opties.aanvaard(content, provider)) {
              await roep(opties.bijSucces, verslag);
              return {
                content,
                provider,
                model,
                finishReason,
                usage,
                ...bediend,
                ...beleidVelden,
                terugval,
              };
            }
            laatsteFout = `${provider}: antwoord afgekeurd`;
            await roep(opties.bijFout, { ...verslag, fout: laatsteFout });
            if (!opties.herkansBijAfkeuring) break;
            herkansing = true;
          }

          laatsteFout =
            `${provider} gaf lege inhoud (finish_reason=${finishReason})`;
          console.warn(`[ai:${label}] ${laatsteFout}, poging ${poging}`);
          await roep(opties.bijFout, { ...verslag, fout: laatsteFout });
          herkansing = true;
        }
      } catch (err) {
        if (err instanceof AiQuotumFout) throw err;
        const afgebroken = err instanceof DOMException &&
          (err.name === "TimeoutError" || err.name === "AbortError");
        laatsteFout = `${provider}: ${
          afgebroken ? "afgebroken (timeout of deadline)" : foutTekst(err)
        }`;
        laatsteStatus = 0;
        console.warn(`[ai:${label}] ${laatsteFout}`);
        await roep(opties.bijFout, {
          ...basis,
          duurMs: Date.now() - start,
          status: 0,
          fout: laatsteFout,
        });
        if (opties.signal?.aborted) break;
        // Een netwerkfout (DNS, connection reset) krijgt dezelfde herkansing als een
        // 5xx. Een timeout niet: die zou de wachttijd enkel verdubbelen.
        herkansing = !afgebroken;
      }

      if (!herkansing || poging >= pogingen) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (opties.signal?.aborted) break;
  }

  throw new AiOnbeschikbaar(
    `No AI provider available (sleutels: ${beschikbaar.join("+") || "geen"}${
      laatsteFout ? `; laatste fout: ${laatsteFout}` : ""
    })`,
    laatsteStatus,
  );
}

/**
 * Providers die spraak aankunnen, in volgorde van voorkeur, ZONDER beleid.
 *
 * Onder beleid (project gezet) beslist `beleid/ai-beleid.json` de volgorde
 * (`basis["audio-in"]` plus `voorrang`), niet deze lijst. Sinds beleid v12
 * (8 nov 2026) staat voor project `podcast` (ASR op de VPS) het gratis niveau
 * van Gemini eerst en gaat het bij quotum of 429 verder via Lovable. De lokale Whisper staat als niet-
 * aanroepbare provider in het beleid: de laatste terugval, buiten deze keten.
 *
 * `gemini` staat vóór `lovable` omdat Google's eigen API spraak GRATIS doet
 * (gemeten 19-09-2026) terwijl dezelfde modellen via de Lovable-gateway per
 * token worden aangerekend. Lovable blijft erachter staan als terugval: valt
 * het gratis dagquotum weg (429) of ontbreekt `GEMINI_API_KEY`, dan loopt
 * spraak gewoon door op de betalende route in plaats van te breken.
 *
 * ⚠️ Een provider zonder sleutel wordt overgeslagen, niet als fout gemeld. Staat
 * `GEMINI_API_KEY` nergens, dan valt alles stilzwijgend terug op Lovable en
 * betaal je zonder dat iemand het merkt. De logregel per poging (`bijSucces`)
 * is de plek waar dat zichtbaar wordt: die vermeldt de provider.
 */
export const AUDIO_PROVIDERS: AiProvider[] = ["gemini", "lovable", "scaleway"];

/** Whisper bij Scaleway (Parijs): multipart, geen chat-completions. */
export const SCALEWAY_AUDIO_ENDPOINT =
  "https://api.scaleway.ai/v1/audio/transcriptions";

/**
 * De multipart-body voor Whisper. Whisper volgt geen opdracht: `systeem`, `opdracht` en `domein`
 * tellen hier niet mee, enkel de taal en een korte contexthint (`prompt`).
 */
export function bouwScalewayAudioForm(o: {
  model: string;
  base64: string;
  formaat: string;
  taal?: string;
  domein?: string;
}): FormData {
  const form = new FormData();
  form.set("model", o.model);
  if (o.taal) form.set("language", o.taal.slice(0, 2).toLowerCase());
  if (o.domein) form.set("prompt", o.domein);
  const bytes = Uint8Array.from(atob(o.base64), (c) => c.charCodeAt(0));
  form.set("file", new Blob([bytes]), `opname.${o.formaat}`);
  return form;
}

export interface AudioOpties extends BeleidOpties {
  /** Naam in de logregels, bv. "transcribe-and-analyze". */
  label: string;
  /** De audio als base64, zonder `data:`-voorvoegsel. */
  base64: string;
  /**
   * Formaat van de opname. Moet in `AUDIO_FORMATEN` of `VIDEO_FORMATEN` zitten.
   * Een videoformaat gaat als video-deel mee, audio als `input_audio`.
   */
  formaat: MediaFormaat;
  /** Instructie voor het model. Zonder opgave een letterlijke transcriptie. */
  systeem?: string;
  /** Vraag bij de audio. Zonder opgave een neutrale transcriptie-opdracht. */
  opdracht?: string;
  /** Tweeletterige taalhint, bv. "nl". */
  taal?: string;
  /**
   * Waar de opname over gaat, bv. "voeding: wat iemand at of dronk".
   *
   * Stuurt de AKOESTISCHE keuze bij een kort of los woord, waar het model
   * anders het dichtstbijzijnde alledaagse woord pakt. Gemeten 16-09-2026 in
   * Foodie: "druiven" werd "draai".
   *
   * Het domein belandt in de SYSTEEMPROMPT (`audioSysteem`), niet achteraan de
   * opdracht: de systeemrol stuurt hoe het model luistert, en een hint aan het
   * eind komt te laat om de akoestische keuze te halen.
   *
   * Dit maakt de poort die het transcript beoordeelt NIET overbodig. De hint
   * zegt waar het over gaat, niet dat er iets moet zijn: een model dat twijfelt
   * vult plausibel aan, en een domeinhint maakt dat aanvullen juist
   * geloofwaardiger. Daarom staat het verbod achteraan in de systeemprompt, als
   * laatste instructie, en toetst de aanroeper het resultaat alsnog.
   */
  domein?: string;
  maxTokens?: number;
  temperature?: number;
  /** Providers in volgorde. Standaard `AUDIO_PROVIDERS`. */
  volgorde?: AiProvider[];
  /**
   * Model of modellen bij Lovable, in volgorde van voorkeur. Standaard
   * `STANDAARD_MODELLEN.lovableAudio`. Een enkele string mag ook.
   */
  model?: string | string[];
  /** Pogingen per provider, standaard 1. */
  pogingen?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  sleutels?: Partial<Record<AiProvider, string>>;
  bijSucces?: (poging: AiPoging) => void | Promise<void>;
}

export interface AudioAntwoord {
  tekst: string;
  provider: AiProvider;
  model: string;
  usage?: AiVerbruik;
  type?: AiType;
  gegevens?: Gegevens;
  terugval?: boolean;
}

/**
 * Taalcode naar een naam die een model echt als instructie leest.
 *
 * ⚠️ "De spreker spreekt nl." is een ISO-code, geen zin. Een taalnaam stuurt
 * beter, en bij Nederlands is **Vlaams** preciezer dan "Nederlands": de sprekers
 * van deze apps zijn Vlaams, en dat stuurt zowel de woordkeuze (pistolet, frigo,
 * croque, choco) als de klankherkenning. Een onbekende code gaat ongewijzigd
 * mee - beter een ruwe hint dan geen.
 */
const TAALNAMEN: Record<string, string> = {
  nl: "Vlaams (Belgisch Nederlands)",
  en: "Engels",
  fr: "Frans",
  de: "Duits",
  es: "Spaans",
  it: "Italiaans",
  pt: "Portugees",
  pl: "Pools",
  tr: "Turks",
  ar: "Arabisch",
};

/** Geeft de taalnaam voor een code, of de code zelf als die onbekend is. */
export function taalnaam(code: string): string {
  return TAALNAMEN[code.slice(0, 2).toLowerCase()] ?? code;
}

const AUDIO_SYSTEEM =
  "Je bent een transcriptie-assistent. Geef ALLEEN de exacte transcriptie terug. " +
  "Corrigeer geen woorden, vervang niets semantisch en vul niets aan wat je niet gehoord hebt.";

/**
 * Systeemprompt wanneer de aanroeper een domein meegeeft.
 *
 * ⚠️ Het domein staat in de SYSTEEMROL en niet enkel in de opdracht: de
 * systeemrol stuurt hoe het model luistert, de opdracht zegt wat het oplevert.
 * Een hint achteraan de opdracht komt te laat om de akoestische keuze te halen.
 *
 * De volgorde binnen deze tekst is bewust: eerst WAT het model is, dan het
 * domein als luisterkader, en pas daarna het verbod. Het verbod staat achteraan
 * omdat het de laatste instructie is die telt bij een twijfelgeval.
 */
function audioSysteem(domein: string): string {
  return "Je bent een transcriptie-assistent voor korte gesproken notities over " +
    `${domein}. ` +
    "Klinkt een woord als twee mogelijkheden, kies dan de mogelijkheid die in " +
    "deze context een bestaand woord is; bij gelijke waarschijnlijkheid kies je " +
    "wat je letterlijk hoorde. " +
    "Geef ALLEEN de transcriptie terug. Corrigeer geen woorden, vervang niets " +
    "semantisch en vul NOOIT iets aan wat je niet gehoord hebt: het domein is " +
    "een luisterkader, geen reden om er iets bij te bedenken.";
}

/**
 * Zet spraak om naar tekst.
 *
 * ⛔ Dit loopt NIET via `callAi`: die keten spreekt providers aan die audio niet
 * kennen, en DeepSeek is er daar één van. Dit is de ene plek waar spraak naar
 * tekst loopt; de volgorde van de providers komt uit het beleid (type `audio-in`),
 * niet uit de aanroeper.
 *
 * ⚠️ Het model aanvaardt enkel de formaten uit `AUDIO_FORMATEN`. Geef je iets
 * anders (`webm`, `mp4`), dan weigert de gateway dat niet netjes maar VERZINT ze
 * een plausibele transcriptie. Daarom weigert deze functie zo'n formaat zelf, met
 * een `TypeError`, in plaats van het door te laten: een stil verzonnen antwoord is
 * erger dan een harde fout. Herverpak in de browser naar 16 kHz mono WAV.
 */
export async function transcribeerAudio(
  opties: AudioOpties,
): Promise<AudioAntwoord> {
  const project = aiProject(opties);
  if (!project || !verbruiksadres()) return await transcribeerAudioKern(opties);
  const type: AiType = opties.type ?? "audio-in";
  const label = opties.gegevens !== undefined;
  try {
    const a = await transcribeerAudioKern(opties);
    meldAiVerbruik({
      project,
      provider: a.provider,
      type: a.type ?? type,
      usd: kostVan(a.model, a.usage),
      terugval: !!a.terugval,
      label,
    });
    return a;
  } catch (e) {
    meldAiVerbruik({ project, provider: "geen", type, label, fout: true });
    throw e;
  }
}

async function transcribeerAudioKern(
  opties: AudioOpties,
): Promise<AudioAntwoord> {
  const video = isVideoFormaat(opties.formaat);
  if (
    !video &&
    !(AUDIO_FORMATEN as readonly string[]).includes(opties.formaat)
  ) {
    throw new TypeError(
      `Formaat "${opties.formaat}" wordt niet ondersteund (audio: ${
        AUDIO_FORMATEN.join(", ")
      }; video: ${VIDEO_FORMATEN.join(", ")})`,
    );
  }

  const audioKeuze = await kiesVoorAanroep(
    opties.label,
    opties.type ?? "audio-in",
    opties,
    video
      ? AUDIO_PROVIDERS.filter((p) => p !== "scaleway")
      : opties.volgorde
      ? AUDIO_PROVIDERS
      : AUDIO_PROVIDERS.filter((p) =>
        // Een eigen opdracht (samenvatten, JSON) kan Whisper niet uitvoeren.
        p !== "scaleway" || !(opties.opdracht || opties.systeem)
      ),
    ["gemini", "lovable", "scaleway"],
  );
  const volgorde = audioKeuze.volgorde;
  const audioBeleid = audioKeuze.uitslag
    ? { type: audioKeuze.uitslag.type, gegevens: audioKeuze.uitslag.gegevens }
    : {};
  // De keten loopt hier over PROVIDERS en binnen elke provider over MODELLEN.
  // De modelnamen verschillen per provider: Google's eigen API kent
  // "gemini-3.5-flash-lite", de Lovable-gateway kent dat als
  // "google/gemini-2.5-flash-lite". Een naam van de ene route werkt niet op de
  // andere - vandaar een lijst per provider in plaats van een gedeelde.
  //
  // Een expliciet meegegeven `model` geldt voor ELKE provider in de volgorde.
  // Dat is bewust: wie een model afdwingt, wil dat model en niet stilzwijgend
  // een ander. Wil je per provider iets anders, geef dan `volgorde` met één
  // provider en roep tweemaal aan.
  const opgegeven =
    (Array.isArray(opties.model)
      ? opties.model
      : opties.model
      ? [opties.model]
      : []).filter(Boolean);
  const modellenVoor = (provider: AiProvider): string[] =>
    provider === "scaleway"
      ? [STANDAARD_MODELLEN.scalewayAudio]
      : opgegeven.length > 0
      ? opgegeven
      : provider === "gemini"
      ? [...STANDAARD_MODELLEN.geminiAudio]
      : [...STANDAARD_MODELLEN.lovableAudio];
  const pogingen = Math.max(1, opties.pogingen ?? 1);
  const taalhint = opties.taal
    ? ` De spreker spreekt ${taalnaam(opties.taal)}.`
    : "";
  // Het domein zit in de SYSTEEMPROMPT (zie `audioSysteem`), niet hier: een hint
  // achteraan de opdracht komt te laat om de akoestische keuze te sturen.
  //
  // Deze opdracht zegt wat het model moet OPLEVEREN. Twee dingen zijn bewust
  // concreet in plaats van verbiedend geformuleerd: wat te doen bij een half
  // verstaan woord (liever weglaten dan gokken) en wat te doen bij stilte
  // (exact NIETS_VERSTAAN). Een model dat alleen hoort wat het NIET mag doen,
  // kiest bij twijfel alsnog iets plausibels.
  const opdracht = opties.opdracht ??
    `Transcribeer dit ${
        video ? "videobericht" : "audiobericht"
      } woord voor woord.` +
      " Behoud komma's en opsommingen exact zoals uitgesproken." +
      taalhint +
      " Versta je een woord maar half, geef dan wat je hoorde en gok niet naar iets langers." +
      " Hoor je helemaal geen verstaanbare spraak, antwoord dan met exact dit woord: NIETS_VERSTAAN.";

  const beschikbaar: string[] = [];
  let laatsteFout = "";
  let laatsteStatus = 0;

  for (const provider of volgorde) {
    const sleutel = leesSleutel(provider, opties);
    if (!sleutel) continue;
    beschikbaar.push(provider);
    const terugval = beschikbaar.length > 1;

    // Gaat aan bij een 429 op de gratis route: alle modellen van deze provider
    // delen hetzelfde projectquotum, dus ze zijn allemaal tegelijk op.
    let quotumOp = false;

    for (const model of modellenVoor(provider)) {
      for (let poging = 1; poging <= pogingen; poging++) {
        const start = Date.now();
        let status = 0;
        try {
          // ogg (Telegram-spraakberichten) kan niet via Google's OpenAI-route:
          // die geeft 400 "Valid formats are: [wav, mp3]" (gemeten 1-11-2026). De
          // eigen generateContent-route leest ogg wel, met dezelfde sleutel en
          // dezelfde modelnamen. Enkel dat geval gaat langs die weg; de andere
          // formaten blijven op de geteste OpenAI-route.
          const natief = provider === "gemini" && !video &&
            (GEMINI_NATIEF_FORMATEN as readonly string[]).includes(
              opties.formaat,
            );
          const systeemTekst = opties.systeem ??
            (opties.domein ? audioSysteem(opties.domein) : AUDIO_SYSTEEM);
          const resp = provider === "scaleway"
            ? await fetch(SCALEWAY_AUDIO_ENDPOINT, {
              method: "POST",
              headers: { Authorization: `Bearer ${sleutel}` },
              signal: combineerSignalen(opties.timeoutMs, opties.signal),
              body: bouwScalewayAudioForm({
                model,
                base64: opties.base64,
                formaat: opties.formaat,
                taal: opties.taal,
                domein: opties.domein,
              }),
            })
            : natief
            ? await fetch(geminiNatiefAdres(model), {
              method: "POST",
              headers: {
                "x-goog-api-key": sleutel,
                "Content-Type": "application/json",
              },
              signal: combineerSignalen(opties.timeoutMs, opties.signal),
              body: JSON.stringify(bouwGeminiAudioBody({
                systeem: systeemTekst,
                opdracht,
                base64: opties.base64,
                formaat: opties.formaat,
                maxTokens: opties.maxTokens ?? 500,
                temperature: opties.temperature ?? 0.1,
              })),
            })
            : await fetch(ENDPOINT[provider], {
              method: "POST",
              headers: {
                Authorization: `Bearer ${sleutel}`,
                "Content-Type": "application/json",
              },
              signal: combineerSignalen(opties.timeoutMs, opties.signal),
              body: JSON.stringify({
                model,
                messages: [
                  {
                    role: "system",
                    content: opties.systeem ??
                      (opties.domein
                        ? audioSysteem(opties.domein)
                        : AUDIO_SYSTEEM),
                  },
                  {
                    role: "user",
                    content: [
                      video
                        ? {
                          type: "video",
                          video: {
                            data: opties.base64,
                            format: opties.formaat,
                          },
                        }
                        : {
                          type: "input_audio",
                          input_audio: {
                            data: opties.base64,
                            format: opties.formaat,
                          },
                        },
                      { type: "text", text: opdracht },
                    ],
                  },
                ],
                max_tokens: opties.maxTokens ?? 500,
                temperature: opties.temperature ?? 0.1,
              }),
            });
          status = resp.status;
          const ruw = await resp.json().catch(() => ({}));
          // Het native antwoord krijgt dezelfde vorm als het OpenAI-antwoord,
          // zodat de foutafhandeling en de verbruiksteller hieronder één pad houden.
          const data = natief ? leesGeminiNatief(ruw) : ruw;
          const tekst = provider === "scaleway"
            ? String(data?.text ?? "").trim()
            : data?.choices?.[0]?.message?.content ?? "";
          const duurMs = Date.now() - start;

          if (!resp.ok || !tekst) {
            if (
              !resp.ok && isTegoedFout(status, JSON.stringify(data ?? ""))
            ) {
              markeerTegoedOp(provider, sleutel);
            }
            laatsteStatus = status;
            laatsteFout = `${provider} gaf ${status}${
              tekst ? "" : " (lege inhoud)"
            }`;
            console.warn(`[audio:${opties.label}] ${laatsteFout}`);
            await roep(opties.bijSucces, {
              label: opties.label,
              provider,
              model,
              ...audioBeleid,
              terugval,
              duurMs,
              status,
              fout: laatsteFout,
            });
            // Een 429 op de GRATIS route is geen storing maar een opgebruikt
            // dagquotum: dat is morgen pas over. Herkansen bij hetzelfde model
            // heeft dan geen zin, en het volgende gratis model deelt hetzelfde
            // projectquotum - dus meteen door naar de volgende PROVIDER, waar de
            // betalende gateway klaarstaat. Zonder dit zou een leeg quotum eerst
            // alle gratis modellen aflopen voor spraak weer werkt.
            //
            // ⚠️ Een kale `break` volstaat hier NIET: die verlaat enkel de
            // pogingenlus, waarna de modellus vrolijk het tweede gratis model
            // probeert. Vandaar een vlag die de hele provider overslaat.
            if (status === 429 && provider === "gemini") {
              quotumOp = true;
              break;
            }
            // Een 5xx, 429 of leeg antwoord is tijdelijk: opnieuw bij hetzelfde
            // model. Een 4xx betekent dat DIT model het niet aankan (ingetrokken,
            // formaat geweigerd) - dan heeft herkansen geen zin en is het volgende
            // model aan de beurt. ⚠️ Zonder die tweede tak zou een ingetrokken
            // standaardmodel de hele spraakweg platleggen terwijl de terugval klaarstaat.
            if (status === 429 || status >= 500 || !tekst) continue;
            break;
          }

          await roep(opties.bijSucces, {
            label: opties.label,
            provider,
            model,
            ...audioBeleid,
            terugval,
            duurMs,
            status,
            usage: data?.usage,
            lengte: tekst.length,
          });
          return {
            tekst,
            provider,
            model,
            usage: data?.usage,
            ...audioBeleid,
            terugval,
          };
        } catch (e) {
          laatsteFout = `${provider}: ${foutTekst(e)}`;
          console.warn(`[audio:${opties.label}] ${laatsteFout}`);
          await roep(opties.bijSucces, {
            label: opties.label,
            provider,
            model,
            ...audioBeleid,
            terugval,
            duurMs: Date.now() - start,
            status,
            fout: laatsteFout,
          });
        }
        if (opties.signal?.aborted) break;
      }
      if (quotumOp || opties.signal?.aborted) break;
    }
    if (opties.signal?.aborted) break;
  }

  throw new AiOnbeschikbaar(
    `No audio provider available (sleutels: ${beschikbaar.join("+") || "geen"}${
      laatsteFout ? `; laatste fout: ${laatsteFout}` : ""
    })`,
    laatsteStatus,
  );
}

/**
 * Providers die beeld kunnen, in volgorde. Sinds 26-12-2026 Meta (Muse) eerst en Lovable erachter
 * (Peter: gratis Gemini, dan Muse, dan Lovable). Gratis Gemini staat er niet in: elk beeldmodel gaf
 * die dag 429 zonder dat er iets verbruikt was, het gratis beeldquotum is nul.
 */
export const BEELD_PROVIDERS: AiProvider[] = ["meta", "lovable"];

export interface BeeldOpties extends BeleidOpties {
  /** Naam in de logregels, bv. "telegram-webhook". */
  label: string;
  /** De prompt voor het beeld, in het Engels. */
  prompt: string;
  /**
   * Model of modellen bij Lovable, in volgorde van voorkeur. Standaard
   * `STANDAARD_MODELLEN.lovableBeeld`. Een enkele string mag ook.
   */
  model?: string | string[];
  /**
   * Verhouding als "BxH", bv. "1792x1024" voor liggend. Enkel Meta volgt dit
   * (het zet de verhouding, niet de exacte pixelmaat); de Gemini-modellen op
   * Lovable negeren elke maatvraag en krijgen het veld niet mee.
   */
  formaat?: string;
  /** Hoeveel bytes het beeld hoogstens mag zijn. Standaard 10 MB. */
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  volgorde?: AiProvider[];
  sleutels?: Partial<Record<AiProvider, string>>;
  bijSucces?: (poging: AiPoging) => void | Promise<void>;
}

export interface BeeldAntwoord {
  /** De ruwe bytes van het beeld. */
  bytes: Uint8Array;
  /** Het mediatype dat het model teruggaf, bv. "image/png". */
  mimeType: string;
  provider: AiProvider;
  model: string;
  usage?: AiVerbruik;
  type?: AiType;
  gegevens?: Gegevens;
  terugval?: boolean;
}

/**
 * Het model antwoordde met tekst in plaats van met een beeld.
 *
 * Dat doet het wanneer het de prompt weigert. Die poging IS aangerekend, en het
 * is een inhoudelijke weigering, geen storing: herkansen bij hetzelfde model
 * heeft dus geen zin. De tekst komt mee zodat de aanroeper hem kan loggen.
 */
export class BeeldGeweigerd extends Error {
  readonly tekst: string;
  readonly model: string;
  constructor(model: string, tekst: string) {
    super(
      `Model ${model} gaf tekst in plaats van een beeld: ${
        tekst.slice(0, 200)
      }`,
    );
    this.name = "BeeldGeweigerd";
    this.model = model;
    this.tekst = tekst;
  }
}

/**
 * Leest het mediatype uit de eerste bytes. Meta zegt in `output_format` wat het
 * stuurde, maar de varianten-Worker van Eendje vertrouwt op het mediatype, dus
 * de bytes zelf zijn de betrouwbaarste bron.
 */
function beeldMime(bytes: Uint8Array, terugval: string): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 &&
    bytes[9] === 0x45
  ) return "image/webp";
  return terugval;
}

/**
 * Genereert een beeld en geeft de bytes terug.
 *
 * Verhuisd uit Eendjes `supabase/functions/_shared/article-image.ts` op
 * 16-09-2026, zodat alle AI-calls van Holie via dit pakket lopen.
 *
 * Dit loopt NIET via `callAi`: DeepSeek genereert geen beelden, dus de keten
 * loopt hier over MODELLEN bij dezelfde provider in plaats van over providers,
 * net als bij `transcribeerAudio`.
 *
 * Drie regels die met bloed geschreven zijn en die elke herschrijving moeten
 * overleven. Ze komen uit de Eendje-implementatie, waar ze allemaal een keer
 * geld of een stille storing gekost hebben:
 *
 * 1. NOOIT OPNIEUW PROBEREN NA EEN TIMEOUT OF NETWERKFOUT. Een beeld dat
 *    server-side al gerenderd is, is al aangerekend, ook als het antwoord jou
 *    nooit bereikt. Een herkansing betekent dan twee keer betalen. Bij een
 *    HTTP-FOUTSTATUS ligt dat anders: dan heeft de gateway niets gerenderd en
 *    niets aangerekend, en mag het volgende model wel.
 * 2. BIJ 402 OF 403 NIET DOORVALLEN naar het volgende model. Die statussen gaan
 *    over de rekening (prepaid potje leeg, of de creditlimiet van de workspace),
 *    niet over het model. Doorvallen raakt dezelfde muur nog een keer en maakt
 *    de fout onleesbaar. Er komt een `AiQuotumFout` uit, zodat de aanroeper het
 *    verschil ziet tussen "geen krediet" en "model stuk".
 * 3. HET MODEL KAN MET TEKST ANTWOORDEN in plaats van met een beeld. Zie
 *    `BeeldGeweigerd`.
 *
 * Het antwoordformaat is dat van de Gemini-modellen op de Lovable-gateway:
 * `choices[0].message.images[0].image_url.url` als data-URL. Zet je hier ooit een
 * model van een andere leverancier in, toets dan EERST of die veldnamen kloppen.
 * Een terugval die stil breekt op het moment dat hij moet inspringen, is erger
 * dan geen terugval.
 *
 * SINDS 0.14.0 LOOPT DE KETEN OOK OVER PROVIDERS: Meta eerst, Lovable erachter.
 * Meta spreekt het images-formaat (`data[0].b64_json`), niet dat van de gateway.
 * Twee dingen wijken daardoor af van de regels hierboven:
 * - Regel 2 geldt PER REKENING. Een 402/403/429 bij Meta zegt niets over het
 *   tegoed bij Lovable, dus dan mag de volgende PROVIDER het proberen. Pas als
 *   er geen provider meer overblijft, komt de `AiQuotumFout` eruit.
 * - Een 200 van Meta zonder beeld is geen weigering met tekst maar een
 *   onverwacht antwoord: de volgende provider mag het proberen. Dat kan één
 *   beeld van $0,01 dubbel kosten; een artikel zonder beeld is erger.
 * Regel 1 blijft onverkort gelden, ook over providers heen.
 */
export async function genereerBeeld(
  opties: BeeldOpties,
): Promise<BeeldAntwoord> {
  const project = aiProject(opties);
  if (!project || !verbruiksadres()) return await genereerBeeldKern(opties);
  const type: AiType = opties.type ?? "beeld-uit";
  const label = opties.gegevens !== undefined;
  try {
    const a = await genereerBeeldKern(opties);
    meldAiVerbruik({
      project,
      provider: a.provider,
      type: a.type ?? type,
      usd: kostVan(a.model, a.usage ?? {}),
      terugval: !!a.terugval,
      label,
    });
    return a;
  } catch (e) {
    meldAiVerbruik({ project, provider: "geen", type, label, fout: true });
    throw e;
  }
}

async function genereerBeeldKern(
  opties: BeeldOpties,
): Promise<BeeldAntwoord> {
  const beeldKeuze = await kiesVoorAanroep(
    opties.label,
    opties.type ?? "beeld-uit",
    opties,
    BEELD_PROVIDERS,
    ["meta", "lovable"],
  );
  const volgorde = beeldKeuze.volgorde;
  const beeldBeleid = beeldKeuze.uitslag
    ? { type: beeldKeuze.uitslag.type, gegevens: beeldKeuze.uitslag.gegevens }
    : {};
  const lovableModellen =
    (Array.isArray(opties.model)
      ? opties.model
      : opties.model
      ? [opties.model]
      : [...STANDAARD_MODELLEN.lovableBeeld]).filter(Boolean);
  const maxBytes = opties.maxBytes ?? 10 * 1024 * 1024;

  const beschikbaar: string[] = [];
  let laatsteFout = "";
  let laatsteStatus = 0;
  let quotumFout: AiQuotumFout | undefined;

  for (const provider of volgorde) {
    const sleutel = leesSleutel(provider, opties);
    if (!sleutel) continue;
    beschikbaar.push(provider);
    const terugval = beschikbaar.length > 1;
    const isMeta = provider === "meta";
    const modellen = isMeta
      ? [...STANDAARD_MODELLEN.metaBeeld]
      : lovableModellen;

    for (const model of modellen) {
      const start = Date.now();
      let status = 0;
      try {
        const resp = await fetch(ENDPOINT[provider], {
          method: "POST",
          headers: {
            Authorization: `Bearer ${sleutel}`,
            "Content-Type": "application/json",
          },
          signal: combineerSignalen(opties.timeoutMs, opties.signal),
          body: JSON.stringify(
            isMeta
              ? {
                model,
                prompt: opties.prompt,
                n: 1,
                response_format: "b64_json",
                output_format: "png",
                ...(opties.formaat ? { size: opties.formaat } : {}),
              }
              : {
                model,
                messages: [{ role: "user", content: opties.prompt }],
                modalities: ["image", "text"],
              },
          ),
        });
        status = resp.status;
        const duurMs = Date.now() - start;

        // Regel 2: dit gaat over de rekening, niet over het model. Geen ander
        // model bij deze provider meer proberen; een andere provider heeft een
        // andere rekening en mag wel.
        if (status === 402 || status === 403 || status === 429) {
          laatsteStatus = status;
          laatsteFout = `${provider} gaf ${status}`;
          console.warn(`[beeld:${opties.label}] ${laatsteFout}`);
          await roep(opties.bijSucces, {
            label: opties.label,
            provider,
            model,
            ...beeldBeleid,
            terugval,
            duurMs,
            status,
            fout: laatsteFout,
          });
          quotumFout = new AiQuotumFout(status === 429 ? 429 : 402);
          break;
        }

        const data = await resp.json().catch(() => ({}));

        if (!resp.ok) {
          laatsteStatus = status;
          laatsteFout = `${provider} gaf ${status}`;
          console.warn(`[beeld:${opties.label}] ${laatsteFout}`);
          await roep(opties.bijSucces, {
            label: opties.label,
            provider,
            model,
            ...beeldBeleid,
            terugval,
            duurMs,
            status,
            fout: laatsteFout,
          });
          // Een foutstatus betekent dat er niets gerenderd en dus niets
          // aangerekend is: het volgende model mag het proberen.
          continue;
        }

        if (isMeta) {
          const b64 = data?.data?.[0]?.b64_json;
          let metaBytes: Uint8Array | undefined;
          if (typeof b64 === "string" && b64) {
            try {
              metaBytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
            } catch {
              metaBytes = undefined;
            }
          }
          if (!metaBytes || metaBytes.length > maxBytes) {
            laatsteStatus = metaBytes ? 413 : status;
            laatsteFout = metaBytes
              ? `beeld te groot (${metaBytes.length} bytes)`
              : "meta gaf 200 zonder leesbaar beeld";
            console.warn(`[beeld:${opties.label}] ${laatsteFout}`);
            await roep(opties.bijSucces, {
              label: opties.label,
              provider,
              model,
              duurMs,
              status,
              usage: data?.usage,
              fout: laatsteFout,
            });
            continue;
          }
          await roep(opties.bijSucces, {
            label: opties.label,
            provider,
            model,
            ...beeldBeleid,
            terugval,
            duurMs,
            status,
            usage: data?.usage,
            lengte: metaBytes.length,
          });
          return {
            bytes: metaBytes,
            mimeType: beeldMime(
              metaBytes,
              `image/${data?.output_format ?? "png"}`,
            ),
            provider,
            model,
            usage: data?.usage,
            ...beeldBeleid,
            terugval,
          };
        }

        const dataUrl = data?.choices?.[0]?.message?.images?.[0]?.image_url
          ?.url;

        // Regel 3: tekst in plaats van een beeld is een weigering, geen storing.
        if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) {
          const tekst = (data?.choices?.[0]?.message?.content ?? "").toString();
          await roep(opties.bijSucces, {
            label: opties.label,
            provider,
            model,
            ...beeldBeleid,
            terugval,
            duurMs,
            status,
            usage: data?.usage,
            fout: "geen beeld in het antwoord",
          });
          throw new BeeldGeweigerd(model, tekst);
        }

        const komma = dataUrl.indexOf(",");
        const kop = dataUrl.slice(0, komma);
        const puntkomma = kop.indexOf(";");
        const mimeType = puntkomma > 5 ? kop.slice(5, puntkomma) : "image/png";

        let bytes: Uint8Array;
        try {
          bytes = Uint8Array.from(
            atob(dataUrl.slice(komma + 1)),
            (c) => c.charCodeAt(0),
          );
        } catch {
          laatsteStatus = status;
          laatsteFout = "base64 niet decodeerbaar";
          console.warn(`[beeld:${opties.label}] ${laatsteFout}`);
          continue;
        }

        if (bytes.length > maxBytes) {
          laatsteStatus = 413;
          laatsteFout = `beeld te groot (${bytes.length} bytes)`;
          console.warn(`[beeld:${opties.label}] ${laatsteFout}`);
          continue;
        }

        await roep(opties.bijSucces, {
          label: opties.label,
          provider,
          model,
          ...beeldBeleid,
          terugval,
          duurMs,
          status,
          usage: data?.usage,
          lengte: bytes.length,
        });
        return {
          bytes,
          mimeType,
          provider,
          model,
          usage: data?.usage,
          ...beeldBeleid,
          terugval,
        };
      } catch (e) {
        // Regel 2 en 3 dragen hun eigen fout: die zijn definitief.
        if (e instanceof AiQuotumFout || e instanceof BeeldGeweigerd) throw e;

        laatsteFout = `${provider}: ${foutTekst(e)}`;
        console.warn(`[beeld:${opties.label}] ${laatsteFout}`);
        await roep(opties.bijSucces, {
          label: opties.label,
          provider,
          model,
          ...beeldBeleid,
          terugval,
          duurMs: Date.now() - start,
          status,
          fout: laatsteFout,
        });
        // Regel 1: na een timeout of netwerkfout NIET herkansen. Het beeld kan
        // server-side al gerenderd en dus aangerekend zijn.
        throw new AiOnbeschikbaar(
          `Beeldgeneratie afgebroken bij ${provider}/${model}: ${laatsteFout}. ` +
            "Bewust GEEN herkansing: een gerenderd beeld is al aangerekend.",
          status,
        );
      }
    }
    if (opties.signal?.aborted) break;
  }

  // Geen enkele provider leverde een beeld en minstens één botste op zijn
  // rekening: dat is de fout die de aanroeper moet zien.
  if (quotumFout) throw quotumFout;

  throw new AiOnbeschikbaar(
    `No image provider available (sleutels:${beschikbaar.join("+") || "geen"}${
      laatsteFout ? `; laatste fout: ${laatsteFout}` : ""
    })`,
    laatsteStatus,
  );
}

/**
 * Peutert JSON uit een modelantwoord: kaal, uit een codeblok, of uit de tekst
 * eromheen. Lukt niets, dan `null`.
 *
 * GEEN SCHEMAVALIDATIE. Wat eruit komt is alleen "dit was geldige JSON"; of de
 * velden kloppen weet enkel de aanroeper, en die controle hoort daar te blijven.
 * Een halfslachtige validatie hier zou de aanroeper doen denken dat het al
 * gebeurd is.
 *
 * ⚠️ KEUZE BIJ HET CODEBLOK: DE EERSTE FENCE WAAR DAN OOK IN DE TEKST.
 * Dit pakket vervangt twee implementaties die hierin verschilden. Tickbook
 * (`parseAIJson`) zocht de eerste fence overal in de tekst; de podcast-pijplijn
 * (`leesOordeel`, `leesEtiketten`) streepte alleen een fence aan het BEGIN en
 * het EIND weg. De eerste variant staat hier, omdat ze strikt meer aankan:
 *   - Een fence middenin ("Hier is het antwoord: ```json ... ```") vindt ze wél;
 *     de strip-variant laat de omringende tekst staan en moet het van stap (c)
 *     hebben, wat misgaat zodra er elders nog een `{` of `}` in de prozatekst
 *     staat.
 *   - Inhoud die geen object of array is (een string, een getal) komt er via de
 *     fence uit; stap (c) zoekt haakjes en vindt die daar niet.
 * Ze breekt geen geval van de strip-variant: een fence aan begin en eind ís de
 * eerste fence. Vindt de regex een fence waar geen geldige JSON in staat, dan
 * valt stap (c) er alsnog op terug - de stappen zijn een keten, geen keuze.
 */
export function leesJson<T = unknown>(
  ruw: string,
  opties?: { vorm?: "object" | "array" },
): T | null {
  const vorm = opties?.vorm ?? "object";
  const open = vorm === "array" ? "[" : "{";
  const dicht = vorm === "array" ? "]" : "}";
  const schoon = ruw.trim();
  if (!schoon) return null;

  // Een geslaagde parse kan `null` opleveren, en dat is iets anders dan "niet
  // gelukt". Daarom een vlag in plaats van null als mislukking.
  const probeer = (tekst: string): { ok: boolean; waarde?: T } => {
    try {
      return { ok: true, waarde: JSON.parse(tekst) as T };
    } catch {
      return { ok: false };
    }
  };

  // (a) Kaal. Het gewone geval: een model met `response_format: json_object`
  // levert precies dit, en dan is de rest van deze functie dode moeite.
  const kaal = probeer(schoon);
  if (kaal.ok) return kaal.waarde ?? null;

  // (b) Uit het eerste codeblok, met of zonder taalaanduiding.
  const fence = schoon.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    const uitFence = probeer(fence[1].trim());
    if (uitFence.ok) return uitFence.waarde ?? null;
  }

  // (c) Van het eerste open haakje tot het laatste sluithaakje. Vangt het
  // veelvoorkomende "hier is je JSON:"-voorwoord en een niet-afgesloten fence.
  const start = schoon.indexOf(open);
  const eind = schoon.lastIndexOf(dicht);
  if (start >= 0 && eind > start) {
    const uitTekst = probeer(schoon.slice(start, eind + 1));
    if (uitTekst.ok) return uitTekst.waarde ?? null;
  }

  return null;
}

/**
 * Tarieven per model, in USD PER TOKEN (niet per miljoen).
 *
 * ⚠️ DE EENHEID IS PER TOKEN. De bronnen rekenden verschillend: de podcast-meter
 * schreef het tarief per token uit, Tickbook schreef `0.27 / 1_000_000`. Hier
 * staat overal het bedrag per token, zodat `schatUsd` gewoon kan vermenigvuldigen.
 *
 * Deze bedragen zijn AFGELEZEN, niet geschat. Verzin er geen bij: een model dat
 * hier niet staat hoort 0 op te leveren (zie `schatUsd`), niet een plausibel
 * cijfer. De Google-tarieven komen van de Stripe-facturen van de Lovable-gateway
 * (723FYVFL-0003 t/m -0012, stabiel over vijf cycli, afgelezen 10 aug 2026); de
 * DeepSeek-tarieven zijn de cache-miss-prijs van $0,27 in / $1,10 uit per M.
 */
export const TARIEVEN: Record<string, { input: number; output: number }> = {
  // Meta Muse (muse-spark-1.3, -1.2, muse-ember-1.0, muse-wonder-1.0): prijs niet afgelezen, dus
  // bewust geen regel: `schatUsd` geeft 0 en meldt "geschat". Vul pas aan met een afgelezen bedrag.
  // Beeldmodellen. `output` is hier beelduitvoer, geen tekst: 20x de
  // tekst-output van gemini-3-flash-preview en 120x de tekst-input.
  "google/gemini-2.5-flash-image": { input: 0, output: 0.00003 },
  "google/gemini-3.1-flash-image-preview": { input: 0, output: 0.00006 },
  // Tekstmodellen op de Lovable-gateway.
  "google/gemini-2.5-pro": { input: 0.00000125, output: 0.00001 },
  "google/gemini-3-flash-preview": { input: 0.0000005, output: 0.000003 },
  "google/gemini-2.5-flash": { input: 0.0000003, output: 0.0000025 },
  // DeepSeek, cache miss.
  "deepseek-flash": { input: 0.27 / 1_000_000, output: 1.10 / 1_000_000 },
  // DeepSeek op Scaleway in EUR (V4.1: 0,60 en 1,80; V4: 0,40 en 0,80 per miljoen), afgelezen op scaleway.com/en/pricing
  // op 22-12-2026. In euro, hier als dollar geteld: de teller zit dus iets te laag.
  "deepseek-v4.1-flash-1214": {
    input: 0.60 / 1_000_000,
    output: 1.80 / 1_000_000,
  },
  "deepseek-v4-flash-0731": {
    input: 0.40 / 1_000_000,
    output: 0.80 / 1_000_000,
  },
  // Oude naam (stille alias van deepseek-flash), voor scripts die hem nog sturen.
  "deepseek-v4-flash": { input: 0.27 / 1_000_000, output: 1.10 / 1_000_000 },
  // Claude Haiku 5.5 tot 100.000 tokens per verzoek; daarboven vijf keer
  // zoveel, dat laat deze tabel buiten beschouwing. Betaald uit het
  // maandtegoed van Claude Max zolang dat niet op is.
  "claude-haiku-5-5": { input: 0.10 / 1_000_000, output: 0.50 / 1_000_000 },
  // Sonnet en Opus (sinds 0.22.0): Eendje-vertalingen, podcast-duiden en losse scripts
  // gebruiken ze. Zonder deze regels telde elke Sonnet-call als 0 USD "geschat" en
  // onderschatte de teller het Claude-verbruik (panel 1 nov 2026, #7). Afgelezen uit de
  // modeltabel van Anthropic (stand 6 okt 2026), first-party API, zonder cache.
  "claude-sonnet-5-5": { input: 2 / 1_000_000, output: 10 / 1_000_000 },
  "claude-sonnet-5": { input: 2 / 1_000_000, output: 10 / 1_000_000 },
  "claude-sonnet-4-6": { input: 3 / 1_000_000, output: 15 / 1_000_000 },
  "claude-opus-5-5": { input: 4 / 1_000_000, output: 20 / 1_000_000 },
  "claude-opus-5": { input: 5 / 1_000_000, output: 25 / 1_000_000 },
  "claude-opus-4-8": { input: 5 / 1_000_000, output: 25 / 1_000_000 },
  // Spraak op Google's eigen gratis API. Nul, en dat is de hele reden dat die
  // route vóór Lovable staat. De modelnamen dragen hier GEEN "google/"-voorvoegsel:
  // dat is precies het verschil tussen deze route en de gateway, dus een
  // verkeerd geplaatste naam valt hier stil terug op 0 en "geschat".
  //
  // ⚠️ Nul geldt zolang er geen billing aan het Google-project hangt. Koppel je
  // daar ooit een kaart aan, dan lopen deze calls stilzwijgend door aan het
  // betaaltarief en klopt deze tabel niet meer.
  // Ook het tekstmodel op de gratis route; zelfde id als het eerste audiomodel.
  "gemini-3.5-flash-lite": { input: 0, output: 0 },
  "gemini-3.1-flash-lite": { input: 0, output: 0 },
};

/**
 * Het tokenaantal van één beeld ligt vast per model - een kortere prompt maakt
 * het dus niet goedkoper. Nodig als terugval voor wanneer de gateway geen
 * `usage` meestuurt: zonder dit zou een beeldcall als gratis geboekt worden,
 * terwijl beeld juist het duurste deel van de rekening is.
 */
const BEELD_TOKENS: Record<string, number> = {
  "google/gemini-2.5-flash-image": 1290,
  "google/gemini-3.1-flash-image-preview": 1120,
};

/**
 * Modellen met een vaste prijs per gelukt beeld, in dollar. Meta rekent
 * `muse-image-1.0` niet per token aan: $0,01 per beeld, los van formaat en
 * redeneerwerk (dev.meta.ai/docs/image-generation, afgelezen 07-10-2026).
 */
const VAST_PER_BEELD: Record<string, number> = {
  "muse-image-1.0": 0.01,
};

/**
 * Rekent tokengebruik om naar dollars.
 *
 * ONBEKEND MODEL GEEFT 0, MET `geschat: true`. Dat is een bewuste keuze uit het
 * origineel en geen vergetelheid: liever een bedrag dat zichtbaar ontbreekt dan
 * een verzonnen bedrag dat in een budgetmeter gaat meetellen. De vlag zegt dat
 * de uitkomst niet op echte cijfers stoelt; wie optelt kan daarop filteren en
 * ziet zo dat er een tarief bijgezet moet worden.
 */
export function schatUsd(
  model: string,
  usage?: AiVerbruik,
  opties: { batch?: boolean } = {},
): {
  usd: number;
  input: number;
  output: number;
  geschat: boolean;
  /** Tokens uit de cache gelezen (sinds 0.34.0); ontbreekt bij een model zonder tarief. */
  cacheLees?: number;
  /** Tokens in de cache geschreven met 5 minuten TTL. */
  cacheSchrijf5m?: number;
  /** Tokens in de cache geschreven met 1 uur TTL. */
  cacheSchrijf1u?: number;
} {
  // Vaste prijs per beeld: het tokenverbruik doet er dan niet toe.
  const vast = VAST_PER_BEELD[model];
  if (vast !== undefined) {
    return {
      usd: vast,
      input: Number(usage?.input_tokens ?? usage?.prompt_tokens ?? 0),
      output: Number(usage?.output_tokens ?? usage?.completion_tokens ?? 0),
      geschat: false,
    };
  }

  const tarief = TARIEVEN[model];
  if (!tarief) return { usd: 0, input: 0, output: 0, geschat: true };

  // OpenAI-vorm of de ruwe Anthropic-vorm (scripts die zelf de Messages API aanspreken).
  const input = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0);
  let output = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0);
  let geschat = false;

  // Geen usage in het antwoord? Voor beeld kennen we het vaste tokenaantal.
  if (!output && BEELD_TOKENS[model]) {
    output = BEELD_TOKENS[model];
    geschat = true;
  }

  // Prompt caching (Anthropic): een schrijf kost 1,25x (5 minuten) of 2x (1 uur) het
  // inputtarief, een lees 0,1x; voor Sonnet 5.5 en Opus 5.5 0,05x (voetnoot 2 van de
  // prijstabel, gelezen 11-11-2026). `input_tokens` telt enkel wat NIET uit/naar de cache ging.
  const c = anthropicCacheTokens(usage);
  const leesFactor = LEES_005.has(model) ? 0.05 : 0.1;
  const cacheUsd = tarief.input *
    (c.lees * leesFactor + c.schrijf5m * 1.25 + c.schrijf1u * 2);
  // De Batch API geeft 50% op alles (input, output en cache); de kortingen stapelen.
  const factor = opties.batch ? 0.5 : 1;

  return {
    usd: (input * tarief.input + output * tarief.output + cacheUsd) * factor,
    input,
    output,
    geschat,
    // Enkel bij echt cacheverkeer, zodat het resultaat zonder cache gelijk blijft aan vroeger.
    ...(c.lees + c.schrijf5m + c.schrijf1u > 0
      ? {
        cacheLees: c.lees,
        cacheSchrijf5m: c.schrijf5m,
        cacheSchrijf1u: c.schrijf1u,
      }
      : {}),
  };
}

/** Modellen waarvan een cache-lees 0,05x van het inputtarief kost (de rest 0,1x). */
const LEES_005 = new Set(["claude-sonnet-5-5", "claude-opus-5-5"]);

/**
 * De cache-tokens uit een Anthropic-`usage`: gelezen, geschreven met 5 minuten en met 1 uur TTL.
 * Zonder uitsplitsing (`cache_creation`) telt elke schrijf als 5 minuten.
 */
export function cacheTokens(
  usage?: AiVerbruik,
): { lees: number; schrijf5m: number; schrijf1u: number } {
  const a = anthropicCacheTokens(usage);
  return { ...a, lees: a.lees + overigeCacheLees(usage) };
}

/**
 * Cache-hits van de andere providers (sinds 0.47.0): DeepSeek `prompt_cache_hit_tokens`,
 * Gemini `cachedContentTokenCount` (rechtstreeks, of via `leesGeminiNatief`) en de
 * OpenAI-vorm `prompt_tokens_details.cached_tokens`. Hier zitten ze IN `prompt_tokens`,
 * anders dan bij Anthropic; daarom telt `schatUsd` ze niet apart bij.
 */
export function overigeCacheLees(usage?: AiVerbruik): number {
  if (!usage) return 0;
  const d = usage.prompt_tokens_details as
    | { cached_tokens?: number }
    | undefined;
  const n = Number(usage.prompt_cache_hit_tokens ?? 0) ||
    Number(d?.cached_tokens ?? 0) ||
    Number(usage.cachedContentTokenCount ?? 0) || 0;
  return Math.max(0, n);
}

/** De Anthropic-cachetokens (de enige met aparte prijs en buiten `prompt_tokens`). */
function anthropicCacheTokens(
  usage?: AiVerbruik,
): { lees: number; schrijf5m: number; schrijf1u: number } {
  const lees = Math.max(0, Number(usage?.cache_read_input_tokens ?? 0) || 0);
  const cr = usage?.cache_creation as
    | { ephemeral_1h_input_tokens?: number }
    | undefined;
  const totaal = Math.max(
    0,
    Number(usage?.cache_creation_input_tokens ?? 0) || 0,
  );
  const schrijf1u = Math.min(
    totaal,
    Math.max(0, Number(cr?.ephemeral_1h_input_tokens ?? 0) || 0),
  );
  return { lees, schrijf5m: totaal - schrijf1u, schrijf1u };
}

// ---------------------------------------------------------------------------
// Batch (sinds 0.34.0): Anthropic's Message Batches API achter de beleidspoort.
// ---------------------------------------------------------------------------

/** Het adres van de Message Batches API. */
export const BATCH_URL = "https://api.anthropic.com/v1/messages/batches";
/** Naam van de omgevingsvariabele voor een aparte batchsleutel (terugval: de gewone sleutel). */
export const BATCH_SLEUTEL_ENV = "ANTHROPIC_BATCH_API_KEY";
/** Providernaam waaronder het AI-beleid batch toelaat of weigert (`toelatingen`). */
export const BATCH_BELEIDSNAAM = "anthropic-batch";
/** Een batch bevat hoogstens zoveel verzoeken (limiet van de API). */
export const BATCH_MAX_VERZOEKEN = 100_000;
/** Standaard tijd tussen twee statusvragen. */
export const BATCH_POLL_MS = 60_000;
/** Standaard wachttijd op een batch: 24 uur (dan verloopt hij) plus een uur marge. */
export const BATCH_MAX_WACHT_MS = 25 * 60 * 60 * 1000;

/**
 * Soorten gegevens waarvoor batch standaard mag, zonder eigen regel in het beleid. Het panel van
 * 11-11-2026: `prive-peter` ja (mits DELETE na het ophalen), `persoon` en `gezondheid` nee. Eén
 * toelating met provider `anthropic-batch` voor die soort gegevens (status `onderbouwd` of
 * `testfase`, eventueel per project) geeft hem vrij; status `uitgesloten` sluit hem af.
 */
export const BATCH_STANDAARD_TOEGELATEN: readonly Gegevens[] = [
  "publiek",
  "prive-peter",
];

/** Een verzoek in een batch. */
export interface BatchVerzoek {
  /** `custom_id`: 1-64 tekens uit `[a-zA-Z0-9_-]`, uniek in de batch. De koppeling loopt hierop. */
  id: string;
  messages: unknown[];
  maxTokens?: number;
  tools?: unknown[];
  toolChoice?: unknown;
  responseFormat?: Record<string, unknown>;
  /** Overschrijft `systemVast` uit de opties, enkel voor dit verzoek. */
  systemVast?: string;
  /** Overschrijft `systemVariabel` uit de opties, enkel voor dit verzoek. */
  systemVariabel?: string;
}

export interface BatchOpties extends AiOpties {
  /**
   * Naam van de omgevingsvariabele met een aparte batchsleutel (een eigen workspace maakt de
   * batches apart zichtbaar en wisbaar). Standaard `ANTHROPIC_BATCH_API_KEY`; ontbreekt die,
   * dan de gewone Anthropic-sleutel.
   */
  batchSleutelEnv?: string;
  /**
   * Time-out per vraag aan de Batch API in ms, los van `timeoutMs` (dat is voor `callAi`).
   * Standaard 120 s voor indienen, 300 s voor de resultaten en 60 s voor de rest.
   */
  batchTimeoutMs?: number;
  /** Tijd tussen twee statusvragen, standaard `BATCH_POLL_MS`. */
  pollMs?: number;
  /** Zo lang wachten op het einde van de batch, standaard `BATCH_MAX_WACHT_MS`; daarna annuleren. */
  maxWachtMs?: number;
  /**
   * Na het ophalen en de terugval, VOOR de DELETE. Schrijf hier de resultaten weg. Gooit dit,
   * dan geen DELETE nu (`wissen: "overgeslagen"`); geldt de DELETE-plicht (alles behalve
   * `publiek`), dan komt de batch in de wiswachtrij en wordt hij bij de volgende run gewist.
   */
  bijResultaten?: (resultaten: BatchResultaat[]) => void | Promise<void>;
  /**
   * `false`: niet wissen (je wist zelf met `wisBatch` na het wegschrijven). Enkel voor
   * `indienBatch` en `ophalenBatch`, waar je het batch-id in de hand hebt; `callAiBatch` weigert
   * het (RangeError) zodra de DELETE-plicht geldt. Standaard `true`.
   */
  wis?: boolean;
  /**
   * Wat de batch niet leverde krijgt geen `callAi`-terugval maar `fout` (intern gebruikt bij
   * afbreken met een signal).
   */
  zonderTerugval?: boolean;
  /** Hoe vaak een voorbijgaande fout bij het ophalen herkanst wordt, standaard 5. */
  maxPollFouten?: number;
  /** Hoe lang na annuleren gewacht wordt op `ended`, standaard 10 minuten. */
  annuleerWachtMs?: number;
}

/** Uitkomst per verzoek. */
export interface BatchResultaat {
  id: string;
  /** `batch`: het resultaat van de Batch API; `terugval`: alsnog via `callAi`. */
  bron: "batch" | "terugval";
  antwoord?: AiAntwoord;
  /** Waarom de batch dit verzoek niet leverde (bij `terugval`). */
  reden?: string;
  /** Ook de terugval faalde: geen antwoord. */
  fout?: string;
}

/** Wat een batch na indienen onthoudt; bewaar het om later op te halen (twee fases). */
export interface BatchHandle {
  batchId: string;
  ids: string[];
  gegevens: Gegevens;
  /** Het resultaat moet na het ophalen gewist worden (alles behalve `publiek`). */
  wisPlicht: boolean;
}

/** Uitkomst van de beleidspoort. */
export interface BatchPoort {
  toegestaan: boolean;
  reden: string;
  gegevens: Gegevens;
  wisPlicht: boolean;
}

export type WisUitkomst = "gewist" | "mislukt" | "overgeslagen";

/** De Batch API weigerde of faalde. */
export class AiBatchFout extends Error {
  readonly status: number;
  constructor(bericht: string, status: number) {
    super(bericht);
    this.name = "AiBatchFout";
    this.status = status;
  }
}

/** De beleidspoort weigerde batch. `callAiBatch` vangt dit zelf op en valt terug op `callAi`. */
export class AiBatchGeweigerd extends Error {
  readonly poort: BatchPoort;
  constructor(poort: BatchPoort) {
    super(`batch geweigerd: ${poort.reden}`);
    this.name = "AiBatchGeweigerd";
    this.poort = poort;
  }
}

/** De sleutel voor batch: de aparte (indien ingesteld) of de gewone Anthropic-sleutel. Nooit loggen. */
function batchSleutel(opties: BatchOpties): string | undefined {
  return leesEnv(opties.batchSleutelEnv ?? BATCH_SLEUTEL_ENV) ||
    leesSleutel("anthropic", opties);
}

/**
 * De beleidspoort voor batch. Batch is niet ZDR-eligible: de API bewaart invoer en uitvoer 29 dagen
 * (opvraagbaar met de sleutel) tot een DELETE ze wist. Daarom:
 *
 * 1. Het AI-beleid moet Anthropic toelaten voor deze aanroep (toelating, projectverbod, witte lijst,
 *    verwerkerscontext, toestemming): dezelfde regels als `callAi`.
 * 2. Per soort gegevens: `publiek` en `prive-peter` mogen standaard (met DELETE-plicht);
 *    `persoon` en `gezondheid` standaard niet. Een toelating met provider `anthropic-batch` in het
 *    beleid beslist per soort gegevens (en per project) anders, in beide richtingen.
 * 3. Zonder project (niet onder beleid) telt enkel een expliciete `gegevens`; zonder die: geweigerd.
 * 4. Er moet een sleutel zijn.
 */
export async function batchToegestaan(
  opties: BatchOpties,
  verzoeken: BatchVerzoek[] = [],
): Promise<BatchPoort> {
  const weiger = (
    reden: string,
    gegevens: Gegevens = opties.gegevens ?? "persoon",
  ): BatchPoort => ({ toegestaan: false, reden, gegevens, wisPlicht: true });
  const project = aiProject(opties);
  let gegevens: Gegevens | undefined = opties.gegevens;
  let beleid: AiBeleid | undefined;
  if (project) {
    try {
      const { uitslag } = await kiesAiVolgorde(batchType(verzoeken, opties), {
        label: opties.label,
        volgorde: ["anthropic"],
        pakket: ["anthropic"],
        project,
        gegevens: opties.gegevens,
        context: opties.context,
        vast: opties.vast,
        toestemming: opties.toestemming,
        // De sleutel toetsen we hieronder zelf (er kan een aparte batchsleutel zijn).
        heeftSleutel: (p) => p === "anthropic" ? true : undefined,
      });
      gegevens = uitslag?.gegevens ?? gegevens;
      if (!uitslag?.volgorde.includes("anthropic")) {
        return weiger("het AI-beleid laat Anthropic niet toe", gegevens);
      }
    } catch (e) {
      if (e instanceof AiBeleidFout) {
        return weiger(`het AI-beleid laat Anthropic niet toe: ${e.message}`);
      }
      throw e;
    }
    beleid = (await huidigAiBeleid(project)).beleid;
  }
  if (!gegevens) {
    return weiger(
      "geen project en geen `gegevens`: batch vraagt een expliciet label",
    );
  }
  const wisPlicht = gegevens !== "publiek";
  const eigen = beleid
    ? geldendeToelating(beleid, BATCH_BELEIDSNAAM, gegevens, project)
    : undefined;
  if (eigen?.regel) {
    if (
      eigen.status !== "uitgesloten" && eigen.regel.toestemming_vereist &&
      !opties.toestemming?.includes(BATCH_BELEIDSNAAM)
    ) {
      return {
        toegestaan: false,
        reden:
          `batch voor "${gegevens}" vraagt toestemming ("${BATCH_BELEIDSNAAM}" in \`toestemming\`)`,
        gegevens,
        wisPlicht,
      };
    }
    if (eigen.status === "uitgesloten") {
      return {
        toegestaan: false,
        reden:
          `het AI-beleid sluit batch uit voor "${gegevens}" (${eigen.regel.reden})`,
        gegevens,
        wisPlicht,
      };
    }
  } else if (!BATCH_STANDAARD_TOEGELATEN.includes(gegevens)) {
    return weiger(
      `batch mag standaard niet voor "${gegevens}" (geef vrij met een toelating "${BATCH_BELEIDSNAAM}" in het beleid)`,
      gegevens,
    );
  }
  if (!batchSleutel(opties)) {
    return weiger("geen Anthropic-sleutel voor batch", gegevens);
  }
  return {
    toegestaan: true,
    reden: eigen?.regel ? "toegelaten door het beleid" : "standaard toegelaten",
    gegevens,
    wisPlicht,
  };
}

const BATCH_ID = /^[a-zA-Z0-9_-]{1,64}$/;

/** Het type aansturing van een batch, zoals `callAi` het afleidt; tools per verzoek tellen mee. */
function batchType(verzoeken: BatchVerzoek[], opties: BatchOpties): AiType {
  return opties.type ??
    (opties.tools || verzoeken.some((v) => v.tools && v.tools.length > 0)
      ? "tools"
      : opties.beeld
      ? "beeld-in"
      : "tekst");
}

function batchHeaders(sleutel: string): Record<string, string> {
  return {
    "x-api-key": sleutel,
    "anthropic-version": "2023-06-01",
    "Content-Type": "application/json",
  };
}

async function batchVraag(
  url: string,
  init: RequestInit,
  opties: BatchOpties,
  standaardMs = 60_000,
): Promise<Response> {
  return await fetch(url, {
    ...init,
    signal: combineerSignalen(
      opties.batchTimeoutMs ?? standaardMs,
      opties.signal,
    ),
  });
}

/** Bouwt de `params` van één verzoek, met dezelfde regels als `callAi` voor Claude. */
function batchParams(
  v: BatchVerzoek,
  opties: BatchOpties,
): Record<string, unknown> {
  return bouwAnthropicBody({
    model: opties.anthropicModel ?? STANDAARD_MODELLEN.anthropic,
    messages: v.messages,
    maxTokens: v.maxTokens ?? opties.maxTokens,
    tools: v.tools ?? opties.tools,
    toolChoice: v.toolChoice ?? opties.toolChoice,
    responseFormat: v.responseFormat ?? opties.responseFormat,
    // Batches duren vaak langer dan 5 minuten: 1 uur is de aanbevolen TTL.
    cacheTtl: opties.cacheTtl === undefined ? "1h" : opties.cacheTtl,
    systemVast: v.systemVast ?? opties.systemVast,
    systemVariabel: v.systemVariabel ?? opties.systemVariabel,
    cacheModus: opties.cacheModus,
  });
}

/**
 * Dient een batch in, na de beleidspoort: gooit `AiBatchGeweigerd` als die sluit, `AiBatchFout`
 * als de API weigert, `RangeError` bij een ongeldige `id` of een lege of te grote batch.
 */
export async function indienBatch(
  verzoeken: BatchVerzoek[],
  opties: BatchOpties,
): Promise<BatchHandle> {
  if (verzoeken.length === 0) throw new RangeError("lege batch");
  if (verzoeken.length > BATCH_MAX_VERZOEKEN) {
    throw new RangeError(
      `een batch bevat hoogstens ${BATCH_MAX_VERZOEKEN} verzoeken`,
    );
  }
  const gezien = new Set<string>();
  for (const v of verzoeken) {
    if (!BATCH_ID.test(v.id)) {
      throw new RangeError(
        `ongeldige id "${v.id}" (1-64 tekens uit a-z, A-Z, 0-9, _ en -)`,
      );
    }
    if (gezien.has(v.id)) throw new RangeError(`dubbele id "${v.id}"`);
    gezien.add(v.id);
  }
  const poort = await batchToegestaan(opties, verzoeken);
  if (!poort.toegestaan) throw new AiBatchGeweigerd(poort);
  const sleutel = batchSleutel(opties)!;
  const r = await batchVraag(
    BATCH_URL,
    {
      method: "POST",
      headers: batchHeaders(sleutel),
      body: JSON.stringify({
        requests: verzoeken.map((v) => ({
          custom_id: v.id,
          params: batchParams(v, opties),
        })),
      }),
    },
    opties,
    120_000,
  );
  if (!r.ok) {
    const detail = (await r.text().catch(() => "")).slice(0, 200);
    throw new AiBatchFout(
      `batch indienen gaf ${r.status} ${detail}`.trim(),
      r.status,
    );
  }
  const data = await r.json().catch(() => ({}));
  const batchId = String(data?.id ?? "");
  if (!batchId) throw new AiBatchFout("batch indienen gaf geen id", r.status);
  console.warn(
    `[ai:${opties.label}] batch ${batchId} ingediend (${verzoeken.length} verzoeken, ${poort.gegevens})`,
  );
  return {
    batchId,
    ids: verzoeken.map((v) => v.id),
    gegevens: poort.gegevens,
    wisPlicht: poort.wisPlicht,
  };
}

/** Status van een batch: `in_progress`, `canceling` of `ended`, met de tellers. */
export async function batchStatus(
  batchId: string,
  opties: BatchOpties,
): Promise<
  { status: string; resultsUrl?: string; telling?: Record<string, number> }
> {
  const sleutel = batchSleutel(opties);
  if (!sleutel) throw new AiBatchFout("geen Anthropic-sleutel voor batch", 0);
  const r = await batchVraag(`${BATCH_URL}/${encodeURIComponent(batchId)}`, {
    method: "GET",
    headers: batchHeaders(sleutel),
  }, opties);
  if (!r.ok) {
    await r.body?.cancel().catch(() => {});
    throw new AiBatchFout(`batch ophalen gaf ${r.status}`, r.status);
  }
  const d = await r.json();
  return {
    status: String(d?.processing_status ?? ""),
    resultsUrl: typeof d?.results_url === "string" ? d.results_url : undefined,
    telling: d?.request_counts,
  };
}

/** Annuleert een lopende batch. Daarna loopt hij via `canceling` naar `ended`. */
export async function annuleerBatch(
  batchId: string,
  opties: BatchOpties,
): Promise<void> {
  const sleutel = batchSleutel(opties);
  if (!sleutel) throw new AiBatchFout("geen Anthropic-sleutel voor batch", 0);
  const r = await batchVraag(
    `${BATCH_URL}/${encodeURIComponent(batchId)}/cancel`,
    { method: "POST", headers: batchHeaders(sleutel) },
    opties,
  );
  await r.body?.cancel().catch(() => {});
  if (!r.ok && r.status !== 404) {
    throw new AiBatchFout(`batch annuleren gaf ${r.status}`, r.status);
  }
}

/** Batches waarvan de DELETE mislukte: `wisOpenBatches` probeert ze opnieuw. */
const wisWachtrij = new Map<string, { sleutel: string; sinds: number }>();

/** Wat nog gewist moet worden (voor tests en diagnose). Geen sleutels. */
export function batchWisWachtrij(): string[] {
  return [...wisWachtrij.keys()];
}

/** Leegt de wiswachtrij (tests). */
export function wisBatchWachtrijLeeg(): void {
  wisWachtrij.clear();
}

function slaap(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

/**
 * Wist een batch bij Anthropic (`DELETE /v1/messages/batches/{id}`), enkel nadat hij `ended` is.
 * Een lopende batch wordt eerst geannuleerd en afgewacht (hoogstens `wachtMs`, standaard 60 s).
 * Een 404 telt als gewist. Mislukt het, dan komt de batch in de wiswachtrij (`wisOpenBatches`) en
 * volgt er een waarschuwing zonder sleutel. Gooit nooit.
 */
export async function wisBatch(
  batchId: string,
  opties: BatchOpties,
  wachtMs = 60_000,
): Promise<"gewist" | "mislukt"> {
  const sleutel = batchSleutel(opties);
  if (!sleutel) {
    console.warn(
      `[ai:${opties.label}] batch ${batchId} niet gewist: geen sleutel`,
    );
    return "mislukt";
  }
  try {
    let st = await batchStatus(batchId, opties).catch((e) => {
      if (e instanceof AiBatchFout && e.status === 404) return undefined;
      throw e;
    });
    if (!st) {
      wisWachtrij.delete(batchId);
      return "gewist";
    }
    if (st.status !== "ended") {
      if (st.status === "in_progress") await annuleerBatch(batchId, opties);
      const eind = Date.now() + wachtMs;
      while (st.status !== "ended" && Date.now() < eind) {
        await slaap(Math.min(Math.max(opties.pollMs ?? 2000, 1), 5000));
        st = await batchStatus(batchId, opties);
      }
      if (st.status !== "ended") {
        throw new AiBatchFout(`batch is nog niet ended (${st.status})`, 0);
      }
    }
    const r = await batchVraag(`${BATCH_URL}/${encodeURIComponent(batchId)}`, {
      method: "DELETE",
      headers: batchHeaders(sleutel),
    }, opties);
    await r.body?.cancel().catch(() => {});
    if (!r.ok && r.status !== 404) {
      throw new AiBatchFout(`batch wissen gaf ${r.status}`, r.status);
    }
    wisWachtrij.delete(batchId);
    return "gewist";
  } catch (e) {
    wisWachtrij.set(batchId, { sleutel, sinds: Date.now() });
    console.warn(
      `[ai:${opties.label}] batch ${batchId} NIET gewist, later opnieuw: ${
        foutTekst(e)
      }`,
    );
    return "mislukt";
  }
}

/**
 * Probeert alle batches in de wiswachtrij opnieuw te wissen. Roep dit af en toe aan (bv. bij het
 * begin van elke run); `callAiBatch` doet het zelf voor het indient. Gooit nooit.
 */
export async function wisOpenBatches(
  opties: BatchOpties,
): Promise<{ gewist: number; mislukt: number }> {
  let gewist = 0, mislukt = 0;
  for (const [id, info] of [...wisWachtrij]) {
    const uit = await wisBatch(id, {
      ...opties,
      // De sleutel van toen, ook als die intussen veranderde.
      sleutels: { ...opties.sleutels, anthropic: info.sleutel },
      batchSleutelEnv: "__niet_ingesteld__",
    }, 0);
    if (uit === "gewist") gewist++;
    else mislukt++;
  }
  return { gewist, mislukt };
}

/** Leest de resultaatregels (JSONL) van een afgelopen batch, gekoppeld op `custom_id`. */
async function leesBatchResultaten(
  resultsUrl: string,
  opties: BatchOpties,
): Promise<Map<string, Record<string, unknown>>> {
  const sleutel = batchSleutel(opties)!;
  const r = await batchVraag(
    resultsUrl,
    {
      method: "GET",
      headers: batchHeaders(sleutel),
    },
    opties,
    300_000,
  );
  if (!r.ok) {
    await r.body?.cancel().catch(() => {});
    throw new AiBatchFout(`batchresultaten gaf ${r.status}`, r.status);
  }
  const uit = new Map<string, Record<string, unknown>>();
  for (const lijn of (await r.text()).split("\n")) {
    if (!lijn.trim()) continue;
    try {
      const o = JSON.parse(lijn);
      if (o && typeof o.custom_id === "string") uit.set(o.custom_id, o);
    } catch {
      // een kapotte regel: dat verzoek valt straks terug op callAi
    }
  }
  return uit;
}

/** Hoeveel terugvallen tegelijk lopen. */
const BATCH_TERUGVAL_PARALLEL = 3;

/**
 * Haalt de resultaten van een afgelopen batch op en koppelt ze op `custom_id` aan `verzoeken`.
 * Elk verzoek dat niet `succeeded` is, of waarvan het antwoord niet bruikbaar is (`refusal`,
 * afgekapt, leeg, afgekeurd door `aanvaard`), gaat alsnog door de gewone `callAi`-keten.
 * Daarna `bijResultaten`, dan de DELETE (tenzij `wis: false`). Verbruik gaat met het batchtarief
 * naar de teller. Is de batch nog niet `ended`: `{ klaar: false, status }`.
 */
export async function ophalenBatch(
  handle: BatchHandle,
  verzoeken: BatchVerzoek[],
  opties: BatchOpties,
): Promise<
  | { klaar: false; status: string }
  | { klaar: true; resultaten: BatchResultaat[]; wissen: WisUitkomst }
> {
  const st = await batchStatus(handle.batchId, opties);
  if (st.status !== "ended") return { klaar: false, status: st.status };
  const ruw = st.resultsUrl
    ? await leesBatchResultaten(st.resultsUrl, opties)
    : new Map<string, Record<string, unknown>>();
  const model = opties.anthropicModel ?? STANDAARD_MODELLEN.anthropic;
  const type: AiType = batchType(verzoeken, opties);
  const project = aiProject(opties);
  const resultaten = new Map<string, BatchResultaat>();
  const terugvallen: { v: BatchVerzoek; reden: string }[] = [];
  const kosten: { usd: number; usage?: AiVerbruik }[] = [];

  for (const v of verzoeken) {
    const lijn = ruw.get(v.id) as
      | {
        result?: {
          type?: string;
          message?: Record<string, unknown>;
          error?: unknown;
        };
      }
      | undefined;
    const res = lijn?.result;
    if (!res) {
      terugvallen.push({ v, reden: "geen resultaat in de batch" });
      continue;
    }
    if (res.type !== "succeeded" || !res.message) {
      const detail = res.type === "errored"
        ? ` ${JSON.stringify(res.error ?? "").slice(0, 160)}`
        : "";
      terugvallen.push({ v, reden: `batch: ${res.type}${detail}` });
      continue;
    }
    const m = leesAnthropicAntwoord(res.message);
    const gebruikt = String(res.message.model ?? model);
    // Een geslaagd verzoek kost geld, ook als we het antwoord afkeuren.
    kosten.push({
      usd: kostVan(gebruikt, m.usage, true),
      usage: m.usage,
    });
    const basis: AiAntwoord = {
      content: m.content,
      provider: "anthropic",
      model: gebruikt,
      finishReason: m.finishReason,
      usage: m.usage,
      type,
      gegevens: handle.gegevens,
      terugval: false,
    };
    if (m.toolCalls && m.toolCalls.length > 0) {
      resultaten.set(v.id, {
        id: v.id,
        bron: "batch",
        antwoord: {
          ...basis,
          toolCall: m.toolCalls[0],
          toolCalls: m.toolCalls,
        },
      });
    } else if (!m.content) {
      terugvallen.push({
        v,
        reden: `batch: lege inhoud (finish_reason=${m.finishReason})`,
      });
    } else if (m.finishReason === "length") {
      terugvallen.push({ v, reden: "batch: afgekapt op max_tokens" });
    } else if (opties.aanvaard && !opties.aanvaard(m.content, "anthropic")) {
      terugvallen.push({ v, reden: "batch: antwoord afgekeurd" });
    } else {
      resultaten.set(v.id, { id: v.id, bron: "batch", antwoord: basis });
    }
  }

  await batchTerugval(terugvallen, resultaten, opties);
  const uitkomst = verzoeken.map((v) => resultaten.get(v.id)!);

  let hookGelukt = true;
  try {
    await opties.bijResultaten?.(uitkomst);
  } catch (e) {
    hookGelukt = false;
    console.warn(
      `[ai:${opties.label}] bijResultaten faalde, batch ${handle.batchId} blijft staan: ${
        foutTekst(e)
      }`,
    );
  }
  let wissen: WisUitkomst = "overgeslagen";
  let openGebleven = false;
  if (hookGelukt && opties.wis !== false) {
    wissen = await wisBatch(handle.batchId, opties);
  } else if (!hookGelukt && handle.wisPlicht) {
    // De DELETE-plicht gaat voor: de batch komt in de wiswachtrij en wordt bij de volgende run
    // gewist (of met `ruimBatchesOp`), ook al is het resultaat niet weggeschreven.
    openGebleven = true;
    wisWachtrij.set(handle.batchId, {
      sleutel: batchSleutel(opties)!,
      sinds: Date.now(),
    });
  }

  // Teller: het halve tarief, de cache-tokens en (op de eerste regel) de DELETE-stand.
  if (project) {
    const label = opties.gegevens !== undefined;
    const stand = wissen !== "overgeslagen"
      ? wissen
      : openGebleven
      ? "mislukt"
      : undefined;
    if (kosten.length === 0) {
      meldAiVerbruik({
        project,
        provider: "anthropic",
        type,
        fout: true,
        batch: true,
        batchWissen: stand,
        label,
      });
    }
    kosten.forEach((k, i) =>
      meldAiVerbruik({
        project,
        provider: "anthropic",
        type,
        usd: k.usd,
        label,
        cache: cacheTokens(k.usage),
        batch: true,
        batchWissen: i === 0 ? stand : undefined,
      })
    );
  }
  return { klaar: true, resultaten: uitkomst, wissen };
}

/** Laat de verzoeken die de batch niet leverde door `callAi` lopen (zelfde beleid en opties). */
async function batchTerugval(
  lijst: { v: BatchVerzoek; reden: string }[],
  resultaten: Map<string, BatchResultaat>,
  opties: BatchOpties,
): Promise<void> {
  const {
    bijResultaten: _b,
    pollMs: _p,
    maxWachtMs: _m,
    batchSleutelEnv: _s,
    wis: _w,
    batchTimeoutMs: _bt,
    zonderTerugval: _zt,
    maxPollFouten: _mp,
    annuleerWachtMs: _aw,
    ...gewoon
  } = opties;
  let volgende = 0;
  const werker = async () => {
    while (volgende < lijst.length) {
      const { v, reden } = lijst[volgende++];
      if (opties.zonderTerugval) {
        resultaten.set(v.id, {
          id: v.id,
          bron: "terugval",
          reden,
          fout: "geen terugval (afgebroken)",
        });
        continue;
      }
      try {
        const antwoord = await callAi(v.messages, {
          ...gewoon,
          maxTokens: v.maxTokens ?? opties.maxTokens,
          tools: v.tools ?? opties.tools,
          toolChoice: v.toolChoice ?? opties.toolChoice,
          responseFormat: v.responseFormat ?? opties.responseFormat,
          systemVast: v.systemVast ?? opties.systemVast,
          systemVariabel: v.systemVariabel ?? opties.systemVariabel,
        });
        resultaten.set(v.id, { id: v.id, bron: "terugval", antwoord, reden });
      } catch (e) {
        resultaten.set(v.id, {
          id: v.id,
          bron: "terugval",
          reden,
          fout: foutTekst(e),
        });
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(BATCH_TERUGVAL_PARALLEL, lijst.length) },
      werker,
    ),
  );
}

/**
 * Batch in één aanroep: poort, indienen, wachten, ophalen, terugval, DELETE. Geeft per verzoek een
 * `BatchResultaat` in de volgorde van `verzoeken`; gooit niet als de batch of de poort faalt, maar
 * laat dan elk verzoek door `callAi` lopen (`bron: "terugval"`, met de reden). Een ongeldige
 * invoer (lege of te grote batch, slechte `id`) gooit wel een `RangeError`.
 *
 * Voor een edge function met een looptijdlimiet: gebruik `indienBatch` en later `ophalenBatch`.
 */
export async function callAiBatch(
  verzoeken: BatchVerzoek[],
  opties: BatchOpties,
): Promise<BatchResultaat[]> {
  if (verzoeken.length === 0) return [];
  if (opties.wis === false) {
    // Zonder batch-id in de hand kan niemand later nog wissen: niet bij een DELETE-plicht.
    const poort = await batchToegestaan(opties, verzoeken);
    if (poort.toegestaan && poort.wisPlicht) {
      throw new RangeError(
        `wis: false kan niet in callAiBatch voor "${poort.gegevens}" (DELETE-plicht); gebruik indienBatch en ophalenBatch`,
      );
    }
  }
  // Eerst opruimen wat een vorige run niet kon wissen.
  if (wisWachtrij.size > 0) await wisOpenBatches(opties);

  const allesTerug = async (reden: string) => {
    console.warn(`[ai:${opties.label}] geen batch, alles via callAi: ${reden}`);
    const resultaten = new Map<string, BatchResultaat>();
    await batchTerugval(
      verzoeken.map((v) => ({ v, reden })),
      resultaten,
      opties,
    );
    return verzoeken.map((v) => resultaten.get(v.id)!);
  };

  let handle: BatchHandle;
  try {
    handle = await indienBatch(verzoeken, opties);
  } catch (e) {
    if (e instanceof RangeError) throw e;
    return await allesTerug(
      e instanceof AiBatchGeweigerd
        ? e.message
        : `indienen faalde: ${foutTekst(e)}`,
    );
  }

  const pollMs = opties.pollMs ?? BATCH_POLL_MS;
  const eind = Date.now() + (opties.maxWachtMs ?? BATCH_MAX_WACHT_MS);
  const maxFouten = opties.maxPollFouten ?? 5;
  let fouten = 0;
  while (true) {
    if (opties.signal?.aborted) {
      return await geefBatchOp(
        handle,
        verzoeken,
        opties,
        "afgebroken door de aanroeper",
        true,
      );
    }
    try {
      const r = await ophalenBatch(handle, verzoeken, opties);
      fouten = 0;
      if (r.klaar) return r.resultaten;
    } catch (e) {
      if (opties.signal?.aborted) continue; // de kop van de lus handelt het af
      if (!batchFoutVoorbijgaand(e) || ++fouten > maxFouten) {
        return await geefBatchOp(
          handle,
          verzoeken,
          opties,
          `ophalen faalde: ${foutTekst(e)}`,
          false,
        );
      }
      // Een voorbijgaande fout (5xx, 429, netwerk) herkansen met backoff; de batch loopt door.
      console.warn(
        `[ai:${opties.label}] batch ${handle.batchId} ophalen faalde (poging ${fouten}/${maxFouten}): ${
          foutTekst(e)
        }`,
      );
      await slaap(
        Math.min(Math.max(pollMs, 1) * 2 ** (fouten - 1), 5 * 60_000),
      );
      continue;
    }
    if (Date.now() >= eind) {
      return await geefBatchOp(
        handle,
        verzoeken,
        opties,
        `na ${
          (opties.maxWachtMs ?? BATCH_MAX_WACHT_MS) / 1000
        } s nog niet klaar`,
        false,
      );
    }
    await slaap(pollMs);
  }
}

/** Is dit een fout waarbij opnieuw proberen zin heeft (5xx, 429, time-out, netwerk)? */
function batchFoutVoorbijgaand(e: unknown): boolean {
  if (e instanceof AiBatchFout) {
    return e.status === 0 || e.status === 429 || e.status >= 500;
  }
  if (e instanceof RangeError || e instanceof AiBatchGeweigerd) return false;
  return true; // fetch zelf faalde: netwerk of time-out
}

/**
 * Een batch die niet normaal afloopt: annuleren (ook bij afbreken door een signal), begrensd
 * wachten tot `ended` (`annuleerWachtMs`), dan ophalen wat al gelukt is. Enkel wat de batch niet
 * leverde (canceled, expired, errored) gaat naar de terugval, behalve bij afbreken: dan krijgt
 * dat een `fout`. Komt de batch niet op `ended`, dan staat hij in de wiswachtrij en op de teller
 * als `batch_wis_mislukt`, en volgt de terugval voor alles.
 */
async function geefBatchOp(
  handle: BatchHandle,
  verzoeken: BatchVerzoek[],
  opties: BatchOpties,
  reden: string,
  afgebroken: boolean,
): Promise<BatchResultaat[]> {
  console.warn(
    `[ai:${opties.label}] batch ${handle.batchId} opgegeven, annuleren: ${reden}`,
  );
  // Zonder het signal van de aanroeper: de opruiming moet ook na een abort lopen.
  const zonder: BatchOpties = {
    ...opties,
    signal: undefined,
    ...(afgebroken ? { zonderTerugval: true } : {}),
  };
  try {
    await annuleerBatch(handle.batchId, zonder);
  } catch (e) {
    // bv. al ended: de statusvraag hieronder beslist
    console.warn(
      `[ai:${opties.label}] batch ${handle.batchId} annuleren mislukte: ${
        foutTekst(e)
      }`,
    );
  }
  const eind = Date.now() + (opties.annuleerWachtMs ?? 10 * 60_000);
  const pollMs = Math.max(opties.pollMs ?? BATCH_POLL_MS, 1);
  let ended = false;
  while (true) {
    try {
      ended = (await batchStatus(handle.batchId, zonder)).status === "ended";
    } catch {
      // een volgende ronde, tot de tijd om is
    }
    if (ended || Date.now() >= eind) break;
    await slaap(Math.min(pollMs, 5000));
  }
  if (ended) {
    try {
      const r = await ophalenBatch(handle, verzoeken, zonder);
      if (r.klaar) return r.resultaten;
    } catch (e) {
      console.warn(
        `[ai:${opties.label}] batch ${handle.batchId} ophalen na annuleren faalde: ${
          foutTekst(e)
        }`,
      );
    }
  }
  // Niet op te halen: de DELETE-plicht blijft staan.
  wisWachtrij.set(handle.batchId, {
    sleutel: batchSleutel(opties)!,
    sinds: Date.now(),
  });
  const project = aiProject(opties);
  if (project && handle.wisPlicht) {
    meldAiVerbruik({
      project,
      provider: "anthropic",
      type: batchType(verzoeken, opties),
      fout: true,
      batch: true,
      batchWissen: "mislukt",
      label: opties.gegevens !== undefined,
    });
  }
  const resultaten = new Map<string, BatchResultaat>();
  await batchTerugval(
    verzoeken.map((v) => ({ v, reden: `batch ${handle.batchId}: ${reden}` })),
    resultaten,
    zonder,
  );
  return verzoeken.map((v) => resultaten.get(v.id)!);
}

/**
 * Ruimt batches op die achterbleven (een proces dat stopte voor de DELETE, een mislukte DELETE
 * zonder wiswachtrij): lijst met de batchsleutel de batches van de workspace op en wis alles wat
 * `ended` is en ouder dan `ouderDanMs`. Een lopende batch blijft staan.
 *
 * ⚠️ Dit wist ALLES wat ended en oud genoeg is in de workspace van de sleutel, ook van andere
 * gebruikers van dezelfde sleutel die hun resultaten nog niet ophaalden. Gebruik daarom een
 * aparte batchsleutel (`ANTHROPIC_BATCH_API_KEY`, eigen workspace) en een `ouderDanMs` ruim boven
 * de tijd die een consument nodig heeft (bv. 3 uur). Gooit nooit.
 */
export async function ruimBatchesOp(
  opties: BatchOpties & { ouderDanMs: number },
): Promise<{ gewist: number; mislukt: number; gezien: number }> {
  const uit = { gewist: 0, mislukt: 0, gezien: 0 };
  const sleutel = batchSleutel(opties);
  if (!sleutel) {
    console.warn(`[ai:${opties.label}] ruimBatchesOp: geen sleutel`);
    return uit;
  }
  const grens = Date.now() - opties.ouderDanMs;
  let na: string | undefined;
  try {
    for (let pagina = 0; pagina < 50; pagina++) {
      const r = await batchVraag(
        `${BATCH_URL}?limit=100${
          na ? `&after_id=${encodeURIComponent(na)}` : ""
        }`,
        { method: "GET", headers: batchHeaders(sleutel) },
        opties,
      );
      if (!r.ok) {
        await r.body?.cancel().catch(() => {});
        throw new AiBatchFout(`batches oplijsten gaf ${r.status}`, r.status);
      }
      const d = await r.json();
      const lijst: {
        id?: string;
        processing_status?: string;
        created_at?: string;
      }[] = Array.isArray(d?.data) ? d.data : [];
      for (const b of lijst) {
        uit.gezien++;
        const gemaakt = Date.parse(String(b.created_at ?? ""));
        if (
          !b.id || b.processing_status !== "ended" ||
          Number.isNaN(gemaakt) || gemaakt > grens
        ) continue;
        const w = await wisBatch(b.id, opties, 0);
        if (w === "gewist") uit.gewist++;
        else uit.mislukt++;
      }
      if (!d?.has_more || !d?.last_id) break;
      na = String(d.last_id);
    }
  } catch (e) {
    console.warn(`[ai:${opties.label}] ruimBatchesOp faalde: ${foutTekst(e)}`);
  }
  return uit;
}
