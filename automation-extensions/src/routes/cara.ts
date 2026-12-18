import { Router, Request, Response } from "express";
import { listScope, ownerFields, scopeMessage } from "../lib/accountScope";
import OpenAI from "openai";
import { supabase } from "../lib/supabase";
import { getLinkedInCookies } from "../lib/linkedin";
import { normalizeProfileUrl } from "../lib/linkedinUrls";

const router = Router();

function getOpenAIClient(): OpenAI {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY environment variable is not set.");
  return new OpenAI({ apiKey });
}

function stripEmojis(text: string): string {
  return text.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{2BFF}\u{200D}\u{FE0F}]/gu, "").replace(/\s+/g, " ").trim();
}

// DB rows are snake_case; the UI reads camelCase session fields.
function toSession(row: any) {
  const messages = Array.isArray(row?.simulated_responses) ? row.simulated_responses : [];
  return {
    id: row.id,
    sessionId: row.conversation_topic,
    personaId: row.persona_id,
    messages,
    lastActivity: row.last_activity || row.created_at || messages[messages.length - 1]?.timestamp || null,
    createdAt: row.created_at || null,
  };
}


/** Script Lab runs share the sessions table; their topic starts with this. */
export const LAB_PREFIX = "lab_";

async function listSessions(personaId?: string, sessionId?: string, kind: "chat" | "lab" = "chat") {
  // Only the connected LinkedIn account's simulations.
  const scope = await listScope();
  if (scope.mode !== "account") return [];
  let q = supabase.from("cara_simulation_sessions").select("*").eq("account_urn", scope.urn).order("last_activity", { ascending: false }).limit(20);
  if (personaId) q = (q as any).eq("persona_id", personaId);
  if (sessionId) q = (q as any).eq("conversation_topic", sessionId);
  q = kind === "lab"
    ? (q as any).like("conversation_topic", `${LAB_PREFIX}%`)
    : (q as any).not("conversation_topic", "like", `${LAB_PREFIX}%`);
  const { data } = await q;
  return (data ?? []).map(toSession).filter((s) => s.messages.length > 0);
}

// GET /api/cara — list profiles
router.get("/", async (req: Request, res: Response): Promise<void> => {
  try {
    // Read-only DB data — does not need a live LinkedIn session.
    const { data: profiles } = await supabase
      .from("profiles")
      .select("*")
      .order("last_updated", { ascending: false })
      .limit(200);

    res.json({ success: true, profiles: profiles ?? [] });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    if (!res.headersSent && !res.destroyed) res.status(500).json({ error: msg });
  }
});

// GET /api/cara/personas
router.get("/personas", async (req: Request, res: Response): Promise<void> => {
  try {
    // Strip characters that have meaning inside a PostgREST or() filter.
    const search = (req.query.search as string | undefined)?.replace(/[,()*%\\]/g, " ").trim();
    const limit = Math.min(Math.max(parseInt(req.query.limit as string || "50") || 50, 1), 200);

    const scope = await listScope();
    if (scope.mode !== "account") { res.json({ success: true, personas: [], scope: scope.reason }); return; }
    let q = supabase.from("cara_personas").select("*").eq("account_urn", scope.urn).order("last_updated", { ascending: false }).limit(limit);
    if (search) q = (q as any).or(`name.ilike.%${search}%,profile_url.ilike.%${search}%`);

    const { data: personas } = await q;
    res.json({ success: true, personas: personas ?? [] });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    if (!res.headersSent && !res.destroyed) res.status(500).json({ error: msg });
  }
});

// DELETE /api/cara/personas
router.delete("/personas", async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.query.id as string;
    if (!id) { res.status(400).json({ error: "id is required." }); return; }

    const scope = await listScope();
    if (scope.mode !== "account") { res.status(409).json({ error: scopeMessage(scope.reason) }); return; }
    const { data: owned } = await supabase.from("cara_personas").select("id").eq("id", id).eq("account_urn", scope.urn).maybeSingle();
    if (!owned) { res.status(404).json({ error: "Persona not found for this LinkedIn account." }); return; }
    await supabase.from("cara_simulation_sessions").delete().eq("persona_id", id);
    await supabase.from("cara_personas").delete().eq("id", id).eq("account_urn", scope.urn);
    res.json({ success: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    if (!res.headersSent && !res.destroyed) res.status(500).json({ error: msg });
  }
});

// GET /api/cara/chat-logs
router.get("/chat-logs", async (req: Request, res: Response): Promise<void> => {
  try {
    const sessions = await listSessions(req.query.personaId as string | undefined);
    res.json({ success: true, sessions });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    if (!res.headersSent && !res.destroyed) res.status(500).json({ error: msg });
  }
});

function _isLinkedInAuthErr(msg: string): boolean {
  const m = msg.toLowerCase();
  if (m.includes("profile not found") || m.includes("no linkedin member")) return false;
  return m.includes("not logged in") || m.includes("authenticate") || m.includes("authentication") ||
         m.includes("cookie") || m.includes("expired") || m.includes("redirect") ||
         m.includes("session") || m.includes("login") || m.includes("authwall");
}
const _AUTH_MSG = "LinkedIn session expired or cookies are invalid. Please re-copy fresh cookies from LinkedIn and try again.";

/** Find a persona for this LinkedIn member, including rows saved with an older URL form (?locale=…, no slash). */
async function findExistingPersona(vanity: string, accountUrn: string): Promise<any | null> {
  const encoded = encodeURIComponent(vanity);
  const filters = [`profile_url.ilike.%/in/${vanity}%`];
  if (encoded !== vanity) filters.push(`profile_url.ilike.%/in/${encoded}%`);
  const { data } = await supabase.from("cara_personas").select("*").eq("account_urn", accountUrn).or(filters.join(",")).limit(20);
  const want = vanity.toLowerCase();
  return (data ?? []).find((row: any) => {
    const n = normalizeProfileUrl(row.profile_url || "");
    return "vanity" in n && n.vanity.toLowerCase() === want;
  }) ?? null;
}

/** Run the Python scrape stream and return its result. Throws with a readable message on failure. */
async function runScrape(
  cookieString: string,
  profileUrl: string,
  postsLimit: number,
  onProgress?: (detail: string, pct: number) => void,
): Promise<any> {
  const backendUrl = process.env.PYTHON_BACKEND_URL?.replace(/\/$/, "") || "http://127.0.0.1:8000";
  const response = await fetch(`${backendUrl}/scrape-stream`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "ngrok-skip-browser-warning": "true", "User-Agent": "Express-Backend" },
    body: JSON.stringify({ cookieString, profileUrl, limit: postsLimit, ownPostsOnly: true }),
  });
  if (!response.ok) throw new Error(`Scraper error: ${response.statusText}`);

  let scrapeResult: any = null;
  const reader = (response.body as any)?.getReader?.() ?? null;
  if (!reader) throw new Error("Scraper returned no data.");
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      let chunk: any;
      try { chunk = JSON.parse(line.slice(6)); } catch { continue; }
      if (chunk.stage === "heartbeat") continue;
      if (chunk.stage === "result") scrapeResult = chunk.data;
      else if (chunk.stage === "error") throw new Error(chunk.detail || "Scraper error");
      else onProgress?.(chunk.detail || "Scraping...", chunk.pct || 0);
    }
  }

  if (!scrapeResult) throw new Error("Scraping failed to return data.");
  if (scrapeResult.error) throw new Error(scrapeResult.error);

  const p = scrapeResult.profile || {};
  scrapeResult.posts = Array.isArray(scrapeResult.posts) ? scrapeResult.posts : [];
  scrapeResult.comments = Array.isArray(scrapeResult.comments) ? scrapeResult.comments : [];
  const hasData = Boolean(
    p.headline || p.about || (p.experiences?.length ?? 0) > 0 || (p.skills?.length ?? 0) > 0 ||
    scrapeResult.posts.length > 0 || scrapeResult.comments.length > 0,
  );
  if (!hasData) {
    throw new Error("Couldn't read any information from this profile (no headline, experience, skills or posts), so a persona can't be built. Check the link or try another profile.");
  }
  return scrapeResult;
}

async function savePersona(existing: any | null, accountUrn: string, profileUrl: string, profile: any, analysis: any, postsAnalyzed: number) {
  const now = new Date().toISOString();
  const row = {
    account_urn: accountUrn,
    profile_url: profileUrl,
    name: profile.name,
    headline: profile.headline || profile.job_title || "",
    location: profile.location || "",
    analysis,
    posts_analyzed: postsAnalyzed,
    scraped_at: now,
    last_updated: now,
  };
  // Update the existing row by id so its simulation sessions stay linked.
  const { data, error } = existing
    ? await supabase.from("cara_personas").update(row).eq("id", existing.id).eq("account_urn", accountUrn).select("*").single()
    : await supabase.from("cara_personas").insert(row).select("*").single();
  if (error) throw new Error(`Could not save persona: ${error.message}`);

  await supabase.from("profiles").upsert({
    profile_url: profileUrl,
    vanity_name: profile.vanityName || "",
    name: profile.name,
    headline: row.headline,
    location: row.location,
    executive_summary: analysis.executiveSummary || "",
    last_updated: now,
    scraped_at: now,
  }, { onConflict: "profile_url" });

  return data;
}

async function analyzeAndSave(rawUrl: string, postsLimitRaw: any, force: boolean, cookieString: string,
  progress?: (stage: string, message: string, pct: number) => void) {
  const normalized = normalizeProfileUrl(String(rawUrl || ""));
  if ("error" in normalized) {
    const e: any = new Error(`${normalized.error}. Expected: https://www.linkedin.com/in/username`);
    e.status = 400;
    throw e;
  }
  // Personas are private to the LinkedIn account that created them.
  const scope = await listScope();
  if (scope.mode !== "account") {
    const e: any = new Error(scopeMessage(scope.reason));
    e.status = 409;
    throw e;
  }
  const existing = await findExistingPersona(normalized.vanity, scope.urn);
  if (existing && !force) return { persona: existing, isExisting: true };

  const postsLimit = Math.min(Math.max(1, Number(postsLimitRaw) || 10), 30);
  progress?.("scrape", "Starting LinkedIn scrape...", 10);
  const scrapeResult = await runScrape(cookieString, normalized.url, postsLimit,
    (detail, pct) => progress?.("scrape", detail, Math.min(55, 10 + pct * 0.45)));

  progress?.("analyze", "Analyzing personality & psychology...", 60);
  const analysis = await performPersonaAnalysis(scrapeResult.profile, scrapeResult.posts, scrapeResult.comments);

  progress?.("save", "Saving to database...", 90);
  const persona = await savePersona(existing, scope.urn, normalized.url, scrapeResult.profile, analysis, scrapeResult.posts.length);
  return { persona, isExisting: false };
}

// POST /api/cara/analyze — scrape + generate persona analysis
router.post("/analyze", async (req: Request, res: Response): Promise<void> => {
  const isStream = req.query.stream === "true" || req.headers.accept === "text/event-stream";
  const { profileUrl, postsLimit = 10, force } = req.body || {};

  if (!isStream) {
    try {
      const cookieString = await getLinkedInCookies(req);
      if (!cookieString) { res.status(401).json({ error: "Not authenticated." }); return; }
      const out = await analyzeAndSave(profileUrl, postsLimit, Boolean(force), cookieString);
      res.json({ success: true, ...out, ...(out.isExisting ? { message: "Persona already exists in database." } : {}) });
    } catch (err: any) {
      if (!res.headersSent && !res.destroyed) {
        const msg: string = err.message || "Unknown error";
        if (err.status === 400 || err.status === 409) { res.status(err.status).json({ error: msg }); return; }
        if (_isLinkedInAuthErr(msg)) { res.status(401).json({ error: _AUTH_MSG }); return; }
        res.status(msg.startsWith("Profile not found") ? 404 : 500).json({ error: msg });
      }
    }
    return;
  }

  // Validate before opening the stream so the client gets a plain 400.
  const check = normalizeProfileUrl(String(profileUrl || ""));
  if ("error" in check) {
    res.status(400).json({ error: `${check.error}. Expected: https://www.linkedin.com/in/username` });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  const sendEvent = (stage: string, message: string, pct: number, data?: any) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify({ stage, message, pct, data })}\n\n`);
  };
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify({ stage: "heartbeat", ts: new Date().toISOString() })}\n\n`);
  }, 15000);

  try {
    const cookieString = await getLinkedInCookies(req);
    if (!cookieString) throw new Error("Not authenticated.");
    const out = await analyzeAndSave(profileUrl, postsLimit, Boolean(force), cookieString, sendEvent);
    sendEvent("done", out.isExisting ? "Persona already exists." : "Analysis complete!", 100, out);
  } catch (err: any) {
    const msg: string = err.message || "Unknown error occurred";
    sendEvent("error", _isLinkedInAuthErr(msg) ? _AUTH_MSG : msg, 100);
  } finally {
    clearInterval(heartbeat);
    if (!res.writableEnded) res.end();
  }
});

function profileContext(profile: any): string {
  const lines: string[] = [];
  lines.push(`Name: ${profile.name || "Unknown"}`);
  if (profile.headline) lines.push(`Headline: ${profile.headline}`);
  if (profile.location) lines.push(`Location: ${profile.location}`);
  if (profile.job_title || profile.current_company) lines.push(`Current role: ${[profile.job_title, profile.current_company].filter(Boolean).join(" at ")}`);
  if (profile.about) lines.push(`About:\n${stripEmojis(profile.about).slice(0, 1500)}`);
  const exps = (profile.experiences || []).slice(0, 6);
  if (exps.length) {
    lines.push("Experience:");
    for (const e of exps) {
      const when = [e.from_date, e.to_date].filter(Boolean).join(" – ");
      const desc = e.description ? ` — ${stripEmojis(String(e.description)).slice(0, 220)}` : "";
      lines.push(`- ${e.position_title || "Role"} at ${e.institution_name || "?"}${when ? ` (${when}${e.duration ? `, ${e.duration}` : ""})` : ""}${desc}`);
    }
  }
  const edus = (profile.educations || []).slice(0, 3);
  if (edus.length) lines.push(`Education: ${edus.map((e: any) => [e.degree, e.institution_name].filter(Boolean).join(", ")).join("; ")}`);
  if ((profile.skills || []).length) lines.push(`Skills: ${profile.skills.slice(0, 25).join(", ")}`);
  const acc = (profile.accomplishments || []).slice(0, 8);
  if (acc.length) lines.push(`Accomplishments: ${acc.map((a: any) => `${a.category}: ${a.title}`).join("; ")}`);
  return lines.join("\n");
}

const LIST_FIELDS: Record<string, string[]> = {
  communicationStyle: ["linguisticPatterns", "shorthand"],
  personalityProfile: ["values", "motivations", "petPeeves", "personalityTraps"],
  professionalInsights: ["industryExpertise", "areasOfExpertise", "challenges", "achievements", "toolsAndTech", "secretHooks"],
  buyerProfile: ["decisionFactors", "likelyObjections", "buyingTriggers", "dealBreakers", "trustBuilders"],
  salesApproach: ["openingAngles", "keyMessages", "doThis", "avoidThis"],
};

/** Make sure every section/list the UI renders exists and has the right type. */
function normalizeAnalysis(a: any): any {
  const out: any = a && typeof a === "object" ? a : {};
  for (const [section, lists] of Object.entries(LIST_FIELDS)) {
    if (!out[section] || typeof out[section] !== "object") out[section] = {};
    for (const key of lists) {
      const v = out[section][key];
      out[section][key] = Array.isArray(v) ? v.filter((x: any) => typeof x === "string" && x.trim()) : typeof v === "string" && v.trim() ? [v] : [];
    }
  }
  const w = Math.round(Number(out.buyerProfile.warmthLevel));
  out.buyerProfile.warmthLevel = Number.isFinite(w) ? Math.min(10, Math.max(1, w)) : 5;
  return out;
}

async function performPersonaAnalysis(profile: any, posts: any[], comments: any[]): Promise<any> {
  const openai = getOpenAIClient();
  const topPosts = [...posts.filter((p: any) => p.text?.trim())].sort((a, b) => (b.reactionsCount || 0) - (a.reactionsCount || 0)).slice(0, 15);
  const postsSummary = topPosts.map((p, i) => `[Post ${i + 1}] (${p.reactionsCount || 0} reactions, ${p.postedDate || "recent"})\n${stripEmojis(p.text).slice(0, 600)}`).join("\n\n---\n\n");
  const commentsSummary = comments.filter((c: any) => c.text?.trim()).slice(0, 10).map((c, i) => `[Comment ${i + 1}]\n${stripEmojis(c.text).slice(0, 400)}`).join("\n\n---\n\n");

  const systemPrompt = `You are Cara, an expert B2B sales psychologist. Build a client avatar from a LinkedIn prospect's real profile, posts and comments so a sales rep can practise selling to them.

Return ONLY valid JSON with exactly this shape (every key required):
{
  "executiveSummary": "3 sentences: who they are professionally, what drives them, how to sell to them",
  "communicationStyle": { "sectionDescription": "1 sentence", "commentStyle": "how they write/engage", "interactionModel": "how they prefer conversations to go", "linguisticPatterns": [], "shorthand": [] },
  "personalityProfile": { "sectionDescription": "1 sentence", "tone": "...", "decisionMakingStyle": "...", "values": [], "motivations": [], "petPeeves": [], "personalityTraps": [] },
  "professionalInsights": { "sectionDescription": "1 sentence", "currentRole": "title at company", "currentFocus": "...", "industryExpertise": [], "areasOfExpertise": [], "challenges": [], "achievements": [], "toolsAndTech": [], "secretHooks": [] },
  "buyerProfile": { "sectionDescription": "1 sentence", "buyerType": "Analytical | Driver | Amiable | Expressive", "warmthLevel": 1-10, "decisionFactors": [], "likelyObjections": [], "buyingTriggers": [], "dealBreakers": [], "trustBuilders": [] },
  "salesApproach": { "sectionDescription": "1 sentence", "bestApproach": "...", "followUpStrategy": "...", "openingAngles": [], "keyMessages": [], "doThis": [], "avoidThis": [] }
}

Rules:
- Fill EVERY list with 3-5 short, specific items (except "shorthand", which may be empty if they use none).
- Ground everything in the data: role, company, career history, skills, about text, posts and comments. Name concrete things (their industry, tools, companies, topics).
- If there are few or no posts, infer from the career history, skills and about section — never write "unclear", "unknown", "N/A" or comment on missing data, notification counts or LinkedIn activity levels.
- buyerType must be exactly one of: Analytical, Driver, Amiable, Expressive.
- openingAngles are full first-message ideas tailored to this person.`;

  const userContent = `PROFILE:\n${profileContext(profile)}\n\nPOSTS (${topPosts.length}):\n${postsSummary || "(no posts)"}\n\nCOMMENTS (${comments.length}):\n${commentsSummary || "(no comments)"}`;

  const completion = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userContent },
    ],
    temperature: 0.5,
    max_tokens: 3500,
    response_format: { type: "json_object" },
  });

  let parsed: any = {};
  try { parsed = JSON.parse(completion.choices[0]?.message?.content || "{}"); } catch { parsed = {}; }
  const analysis = normalizeAnalysis(parsed);
  // Small factual snapshot used by the simulator to stay in character.
  analysis.profileSnapshot = {
    currentRole: [profile.job_title, profile.current_company].filter(Boolean).join(" at ") || profile.headline || "",
    about: stripEmojis(profile.about || "").slice(0, 600),
    location: profile.location || "",
    skills: (profile.skills || []).slice(0, 12),
    experience: (profile.experiences || []).slice(0, 4).map((e: any) => `${e.position_title || ""} at ${e.institution_name || ""}`.trim()),
  };
  return analysis;
}

/** Saves one Script Lab analysis for the connected account. False if it could not be saved. */
export async function saveLabRun(personaId: unknown, script: string, result: any): Promise<boolean> {
  try {
    if (typeof personaId !== "string" || !personaId) return false;
    const scope = await listScope();
    if (scope.mode !== "account") return false;
    const { data: persona } = await supabase.from("cara_personas").select("id").eq("id", personaId).eq("account_urn", scope.urn).maybeSingle();
    if (!persona) return false;
    const now = new Date().toISOString();
    const { error } = await supabase.from("cara_simulation_sessions").insert({
      ...(await ownerFields(scope.urn)),
      persona_id: personaId,
      conversation_topic: `${LAB_PREFIX}${Date.now()}`,
      simulated_responses: [
        { role: "user", content: script, timestamp: now },
        { role: "persona", content: String(result?.response ?? ""), analysis: result?.analysis ?? "", suggestedScript: result?.suggestedScript ?? "", timestamp: now },
      ],
      last_activity: now,
    });
    if (error) console.warn("[cara] could not save Script Lab run:", error.message);
    return !error;
  } catch (err) {
    console.warn("[cara] could not save Script Lab run:", err instanceof Error ? err.message : err);
    return false;
  }
}

// GET /api/cara/generate?personaId=… — saved Script Lab runs
router.get("/generate", async (req: Request, res: Response): Promise<void> => {
  try {
    const runs = await listSessions(req.query.personaId as string | undefined, undefined, "lab");
    res.json({ success: true, runs });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    if (!res.headersSent && !res.destroyed) res.status(500).json({ error: msg });
  }
});

// POST /api/cara/generate — AI only, does not touch LinkedIn
router.post("/generate", async (req: Request, res: Response): Promise<void> => {
  try {
    const { profile, salesScript, chatHistory, mode } = req.body;
    if (!profile) { res.status(400).json({ error: "Profile data is required." }); return; }

    const resolvedMode = mode || "manual";
    const openai = getOpenAIClient();
    let prompt = "";
    let maxTokens = 800;

    if (resolvedMode === "manual") {
      if (!salesScript) { res.status(400).json({ error: "Sales script is required for manual mode." }); return; }
      prompt = `You are Cara, elite Client Avatar Simulation Engine. Evaluate this sales pitch for prospect ${profile.name} (${profile.headline}). Challenges: ${profile.challengesMentioned?.join(", ")}. Values: ${profile.values?.join(", ")}. Pitch: "${salesScript}". Return JSON: { "response": "...", "analysis": "...", "suggestedScript": "..." }`;
    } else if (resolvedMode === "chat-aware") {
      if (!salesScript) { res.status(400).json({ error: "A proposed message is required." }); return; }
      const hist = (chatHistory || []).map((m: any) => `[${m.role?.toUpperCase()}]: ${m.text}`).join("\n");
      prompt = `You are Cara. Analyze this LIVE LinkedIn conversation for prospect ${profile.name}.\n\nHistory:\n${hist || "No prior history"}\n\nProposed next message: "${salesScript}"\n\nReturn JSON: { "response": "...", "analysis": "...", "suggestedScript": "...", "personaInsights": { "buyerType": "...", "warmthLevel": 5, "objections": [], "triggers": [], "dealBreakers": [] } }`;
      maxTokens = 1200;
    } else if (resolvedMode === "script-improver") {
      const hist = (chatHistory || []).map((m: any) => `[${m.role?.toUpperCase()}]: ${m.text}`).join("\n");
      prompt = `You are Cara, Script Improver. Conversation for ${profile.name}:\n${hist || "No conversation"}\n\nGenerate the perfect next message. Return JSON: { "conversationAnalysis": "...", "suggestedScript": "...", "keyInsights": [], "personaInsights": { "buyerType": "...", "warmthLevel": 5, "objections": [], "triggers": [], "dealBreakers": [] } }`;
      maxTokens = 1200;
    } else {
      res.status(400).json({ error: `Invalid mode: ${resolvedMode}.` }); return;
    }

    const completion = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [{ role: "system", content: prompt }],
      response_format: { type: "json_object" },
      temperature: 0.8,
      max_tokens: maxTokens,
    });

    const data = JSON.parse(completion.choices[0]?.message?.content || "{}");
    const saved = resolvedMode === "manual" ? await saveLabRun(req.body.personaId, salesScript, data) : false;
    res.json({ success: true, mode: resolvedMode, saved, ...data });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    if (!res.headersSent && !res.destroyed) res.status(500).json({ error: msg });
  }
});

function list(v: any): string {
  return Array.isArray(v) && v.length ? v.join("; ") : "";
}

function personaSystemPrompt(persona: any): string {
  const a = persona.analysis || {};
  const pp = a.personalityProfile || {};
  const pi = a.professionalInsights || {};
  const bp = a.buyerProfile || {};
  const cs = a.communicationStyle || {};
  const snap = a.profileSnapshot || {};
  const facts = [
    `Name: ${persona.name}`,
    persona.headline && `Headline: ${persona.headline}`,
    (snap.currentRole || pi.currentRole) && `Current role: ${snap.currentRole || pi.currentRole}`,
    (persona.location || snap.location) && `Location: ${persona.location || snap.location}`,
    snap.about && `In their own words: ${snap.about}`,
    list(snap.experience) && `Career: ${list(snap.experience)}`,
    list(snap.skills) && `Skills: ${list(snap.skills)}`,
    a.executiveSummary && `Summary: ${a.executiveSummary}`,
    pi.currentFocus && `Current focus: ${pi.currentFocus}`,
    list(pi.challenges) && `Challenges: ${list(pi.challenges)}`,
    pp.tone && `Tone: ${pp.tone}`,
    list(pp.values) && `Values: ${list(pp.values)}`,
    list(pp.petPeeves) && `Pet peeves: ${list(pp.petPeeves)}`,
    pp.decisionMakingStyle && `Decision making: ${pp.decisionMakingStyle}`,
    (cs.commentStyle || cs.interactionModel) && `How they write: ${[cs.commentStyle, cs.interactionModel].filter(Boolean).join(" ")}`,
    bp.buyerType && `Buyer type: ${bp.buyerType}`,
    bp.warmthLevel !== undefined && `Warmth towards cold outreach: ${bp.warmthLevel}/10`,
    list(bp.likelyObjections) && `Typical objections: ${list(bp.likelyObjections)}`,
    list(bp.buyingTriggers) && `What gets them interested: ${list(bp.buyingTriggers)}`,
    list(bp.dealBreakers) && `Deal breakers: ${list(bp.dealBreakers)}`,
  ].filter(Boolean).join("\n");

  return `You are role-playing ${persona.name}, a real professional receiving LinkedIn messages from a sales rep. Stay fully in character — you are ${persona.name}, not an AI assistant, and you never mention being simulated.

${facts}

How to reply:
- Write like a busy professional on LinkedIn: 1-4 sentences, plain text, no emojis unless the persona uses them, no labels or JSON.
- React realistically to the rep's message: be sceptical of generic pitches, raise your typical objections, warm up only when the rep shows relevance to your role, challenges or values.
- Keep continuity with everything said earlier in the conversation.`;
}

// POST /api/cara/simulate — AI only, works even if the LinkedIn session is down
router.post("/simulate", async (req: Request, res: Response): Promise<void> => {
  try {
    const { personaId, message, sessionId, conversationHistory } = req.body || {};
    if (!personaId) { res.status(400).json({ error: "personaId is required." }); return; }
    if (typeof message !== "string" || !message.trim()) { res.status(400).json({ error: "Message is required." }); return; }
    const text = message.trim().slice(0, 4000);

    const scope = await listScope();
    if (scope.mode !== "account") { res.status(409).json({ error: scopeMessage(scope.reason) }); return; }
    const { data: persona } = await supabase.from("cara_personas").select("*").eq("id", personaId).eq("account_urn", scope.urn).maybeSingle();
    if (!persona) { res.status(404).json({ error: "Persona not found. It may have been deleted — refresh the page." }); return; }

    // Previous turns only; the client may already include the new message at the end.
    const history: { role: string; content: string }[] = (Array.isArray(conversationHistory) ? conversationHistory : [])
      .filter((m: any) => m && typeof m.content === "string" && m.content.trim())
      .map((m: any) => ({ role: m.role === "user" ? "user" : "persona", content: String(m.content).slice(0, 4000) }));
    const last = history[history.length - 1];
    if (last && last.role === "user" && last.content.trim() === text) history.pop();

    const openai = getOpenAIClient();
    const completion = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: personaSystemPrompt(persona) },
        ...history.slice(-30).map((m) => ({ role: (m.role === "user" ? "user" : "assistant") as "user" | "assistant", content: m.content })),
        { role: "user", content: text },
      ],
      temperature: 0.85,
      max_tokens: 400,
    });

    const responseText = completion.choices[0]?.message?.content?.trim() || "Could you tell me a bit more about what you have in mind?";
    const currentSessionId = typeof sessionId === "string" && sessionId ? sessionId : `session_${Date.now()}`;
    const now = new Date().toISOString();

    // Store session: conversation_topic = sessionId, simulated_responses = messages array
    const { data: existingSession } = await supabase
      .from("cara_simulation_sessions")
      .select("id, simulated_responses")
      .eq("persona_id", personaId)
      .eq("conversation_topic", currentSessionId)
      .maybeSingle();

    const newMessages = [
      ...(existingSession?.simulated_responses ?? []),
      { role: "user", content: text, timestamp: now },
      { role: "persona", content: responseText, timestamp: new Date().toISOString() },
    ];

    if (existingSession) {
      await supabase.from("cara_simulation_sessions")
        .update({ simulated_responses: newMessages, last_activity: now })
        .eq("id", existingSession.id);
    } else {
      await supabase.from("cara_simulation_sessions").insert({
        ...(await ownerFields(scope.urn)),
        persona_id: personaId,
        conversation_topic: currentSessionId,
        simulated_responses: newMessages,
        last_activity: now,
      });
    }

    res.json({ success: true, response: responseText, sessionId: currentSessionId, personaName: persona.name, timestamp: now });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    if (!res.headersSent && !res.destroyed) res.status(500).json({ error: msg });
  }
});

// GET /api/cara/simulate — saved sessions (read-only DB data)
router.get("/simulate", async (req: Request, res: Response): Promise<void> => {
  try {
    const sessions = await listSessions(req.query.personaId as string | undefined, req.query.sessionId as string | undefined);
    res.json({ success: true, sessions, total: sessions.length });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    if (!res.headersSent && !res.destroyed) res.status(500).json({ error: msg });
  }
});

export default router;
