// Script and character intelligence via the OpenAI API. Server-only.
// Without OPENAI_API_KEY it returns a deterministic draft so the UI can be wired and tested.
import { engineConfig } from "./config.server";

export interface PlanInput {
  idea: string;
  format: string;
  genre: string;
  language: string;
  audience: string;
  style: string;
  sceneCount: number;
  secondsPerScene: number;
  title?: string | undefined;
  characters?: { name: string; role: string; look: string; personality: string }[]; // reuse from library
}

export interface PlannedCharacter {
  name: string;
  role: string;
  age: string;
  look: string;
  personality: string;
  voice: string;
}
export interface PlannedScene {
  title: string;
  location: string;
  camera: string;
  action: string;
  dialogue: string;
  characters: string[];
  video_prompt: string;
  seconds: number;
}
export interface Plan {
  title: string;
  logline: string;
  synopsis: string;
  episodes: { number: number; title: string; summary: string }[];
  characters: PlannedCharacter[];
  scenes: PlannedScene[];
  script_text: string;
}

const str = { type: "string" } as const;
const PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "logline", "synopsis", "episodes", "characters", "scenes", "script_text"],
  properties: {
    title: str,
    logline: str,
    synopsis: str,
    script_text: str,
    episodes: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["number", "title", "summary"],
        properties: { number: { type: "integer" }, title: str, summary: str },
      },
    },
    characters: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "role", "age", "look", "personality", "voice"],
        properties: { name: str, role: str, age: str, look: str, personality: str, voice: str },
      },
    },
    scenes: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "title",
          "location",
          "camera",
          "action",
          "dialogue",
          "characters",
          "video_prompt",
          "seconds",
        ],
        properties: {
          title: str,
          location: str,
          camera: str,
          action: str,
          dialogue: str,
          characters: { type: "array", items: str },
          video_prompt: str,
          seconds: { type: "integer" },
        },
      },
    },
  },
} as const;

function systemPrompt(i: PlanInput) {
  return [
    "You are the head writer and director of GEO ACCESS, an African-led global AI film studio.",
    `Write a ${i.format} in ${i.language} for a ${i.audience} audience. Genre: ${i.genre}. Visual style: ${i.style}.`,
    `Break it into exactly ${i.sceneCount} scenes of about ${i.secondsPerScene} seconds each, in story order.`,
    "Each scene is one continuous shot that an AI video model will render on its own, so:",
    "- video_prompt must be self-contained, present tense, 40-90 words: subject, appearance (repeat each character's key look every time),",
    "  action, setting, lighting, camera movement and the visual style. No character names alone: always describe them.",
    "- dialogue is at most one or two short lines that fit in the scene length, in the requested language, formatted NAME: line.",
    "- characters lists the names of characters visible in that scene.",
    "Keep characters' appearance identical across scenes. Avoid real celebrities, brands and copyrighted characters.",
    "script_text is a readable screenplay of the whole story (title, logline, episodes, scenes with dialogue).",
    i.characters?.length
      ? `Reuse these existing characters exactly: ${JSON.stringify(i.characters)}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export async function planStory(i: PlanInput): Promise<Plan> {
  const cfg = engineConfig();
  if (!cfg.openaiKey) return mockPlan(i);
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.openaiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: cfg.openaiModel,
      messages: [
        { role: "system", content: systemPrompt(i) },
        { role: "user", content: `${i.title ? `Working title: ${i.title}\n` : ""}Idea: ${i.idea}` },
      ],
      response_format: {
        type: "json_schema",
        json_schema: { name: "production_plan", strict: true, schema: PLAN_SCHEMA },
      },
    }),
  });
  if (!res.ok) throw new Error(`OpenAI error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as {
    choices: { message: { content: string | null; refusal?: string | null } }[];
  };
  const msg = body.choices[0]?.message;
  if (!msg?.content)
    throw new Error(msg?.refusal || "The script could not be generated for this idea.");
  const plan = JSON.parse(msg.content) as Plan;
  plan.scenes = plan.scenes.slice(0, i.sceneCount);
  return plan;
}

/** Returns PNG bytes for a character reference portrait, or null when no key is set. */
export async function characterPortrait(
  c: PlannedCharacter,
  style: string,
): Promise<Uint8Array | null> {
  const cfg = engineConfig();
  if (!cfg.openaiKey) return null;
  const prompt =
    `Character reference portrait, ${style}. ${c.name}, ${c.age ? `age ${c.age}, ` : ""}${c.look}. ` +
    `Expression shows: ${c.personality}. Head and shoulders, facing camera, neutral studio background, soft even light, sharp focus, no text.`;
  const res = await fetch("https://api.openai.com/v1/images/generations", {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.openaiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: cfg.openaiImageModel, prompt, size: "1024x1024", n: 1 }),
  });
  if (!res.ok)
    throw new Error(`OpenAI image error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { data: { b64_json?: string }[] };
  const b64 = body.data[0]?.b64_json;
  if (!b64) throw new Error("No image returned");
  return Uint8Array.from(Buffer.from(b64, "base64"));
}

// ─── Offline draft (no key) ──────────────────────────────────────────────────
function mockPlan(i: PlanInput): Plan {
  const title =
    i.title ||
    i.idea.split(/\s+/).slice(0, 5).join(" ").replace(/^a /i, "The ") ||
    "Untitled Story";
  const chars: PlannedCharacter[] = i.characters?.length
    ? i.characters.map((c) => ({ ...c, age: "", voice: "Warm" }))
    : [
        {
          name: "Amara Banda",
          role: "Lead",
          age: "28",
          look: "young Zambian woman, long braids, gold hoop earrings, elegant chitenge-print dress",
          personality: "brilliant, stubborn, secretly romantic",
          voice: "Warm Alto (F)",
        },
        {
          name: "Kofi Mensah",
          role: "Love interest",
          age: "32",
          look: "Ghanaian man, short fade, trimmed beard, black tuxedo with a red rose",
          personality: "charming, guarded, loyal",
          voice: "Deep Baritone (M)",
        },
      ];
  const beats = [
    "They meet by chance",
    "A secret is revealed",
    "An argument breaks out",
    "A tender confession",
    "A rival appears",
    "Everything falls apart",
    "A daring rescue",
    "The final choice",
  ];
  const places = [
    "Lusaka rooftop at dusk",
    "busy Nairobi market",
    "hospital corridor at night",
    "jazz club stage",
    "village by the Zambezi",
    "rain-soaked city street",
  ];
  const cams = [
    "slow dolly-in",
    "medium close-up",
    "wide establishing shot",
    "over-the-shoulder",
    "handheld tracking",
    "aerial drone",
  ];
  const scenes: PlannedScene[] = Array.from({ length: i.sceneCount }, (_, k) => {
    const a = chars[k % chars.length]!;
    const loc = places[k % places.length]!;
    const cam = cams[k % cams.length]!;
    return {
      title: `Scene ${k + 1}`,
      location: loc,
      camera: cam,
      action: beats[k % beats.length]!,
      dialogue:
        k % 2
          ? `${a.name.split(" ")[0]?.toUpperCase()}: I never stopped thinking about you.`
          : `${a.name.split(" ")[0]?.toUpperCase()}: Some promises are meant to be broken.`,
      characters: [a.name],
      seconds: i.secondsPerScene,
      video_prompt: `${i.style}. ${a.look}, at a ${loc}. ${beats[k % beats.length]}. Camera: ${cam}. Warm cinematic light, shallow depth of field, ${i.genre.toLowerCase()} mood.`,
    };
  });
  return {
    title,
    logline: i.idea || "An unforgettable story.",
    synopsis: i.idea,
    episodes: [{ number: 1, title: "The Beginning", summary: i.idea }],
    characters: chars,
    scenes,
    script_text:
      `TITLE: ${title}\nFORMAT: ${i.format} · ${i.genre} · ${i.language} · ${i.audience}\n\n(Offline draft: add OPENAI_API_KEY for a real script.)\n\n` +
      scenes
        .map((s) => `${s.title.toUpperCase()} — ${s.location}\n${s.action}\n${s.dialogue}`)
        .join("\n\n"),
  };
}
