/**
 * The guide's brain.
 *
 * Layered, and every layer falls through silently to the next:
 *
 *   1. retrieval finds nothing        -> honest miss, no model call at all
 *   2. model answers from excerpts    -> grounded answer
 *   3. model errors / times out / is  -> verbatim excerpt from the site's own
 *      disabled                          copy, which is always safe to say
 *
 * The rule from the talking-avatar-guide skill is that the guide never speaks
 * ungrounded content. Retrieval runs FIRST and gates everything: if the site
 * has nothing to say about a question, no model is asked, so there is nothing
 * to hallucinate from.
 */
import { config } from './config.js';
import { site, locales } from './content.js';
import { excerpts } from './retrieval.js';
import { factsBlock } from './career-facts.js';

/* Lines the server says itself, without the model, in each site language.
   A Spanish visitor who gets an English fallback reads it as the site breaking. */
const LINES = {
  en: {
    miss: 'I don’t have anything about that on this site. '
      + 'Ask me about Anmol’s roles, skills, education, projects or how to get in touch.',
    empty: 'Ask me something about Anmol’s work.',
    more: 'Ask me for more detail if you want it.',
  },
  es: {
    miss: 'No tengo información sobre eso en este sitio. '
      + 'Pregúntame por los puestos, las competencias, la formación o los proyectos de Anmol, o por cómo contactar con él.',
    empty: 'Pregúntame algo sobre la trayectoria de Anmol.',
    more: 'Pregúntame si quieres más detalle.',
  },
};
const lines = (locale) => LINES[locale] ?? LINES.en;

const TIMEOUT_MS = 20_000;
const MAX_QUESTION = 500;

/* references/brain.md keeps ~12 turns and sends ~6. Enough for "what about
   before that?" to resolve; short enough that the model is not re-reading the
   whole conversation on every question. */
const HISTORY_SENT = 6;
const MAX_HISTORY_CHARS = 400;

/* Two renditions, per brain.md: `speech` is what the avatar says aloud,
   `text` is what the bubble shows. A spoken answer that runs past a few
   sentences is a monologue; the bubble can afford more. */
const SPOKEN_CAP = 700;

/**
 * The site's model (`portfolio-website-helper`) carries its own system prompt
 * tuned for Anmol's personal career planning — it answers in a "Reasoning /
 * Next actions / Pillar 3: Career" format aimed at him, not at a visitor.
 * OpenWebUI PREPENDS a model's baked-in prompt rather than replacing it, so
 * this instruction has to actively countermand that persona, not merely set a
 * different one. The format rules below exist for that reason.
 */
function systemPrompt(personName, locale) {
  const rules = [
    `You are the assistant on ${personName}'s personal portfolio website.`,
    `You are speaking to a VISITOR to that website — a recruiter, a client, or a peer.`,
    `You are NOT advising ${personName}, and you are NOT a career planner.`,
    '',
    'ABSOLUTE RULES:',
    `1. Answer ONLY from the numbered excerpts supplied below. They are ${personName}'s own website copy.`,
    '2. If the material does not contain the answer, say you do not have that on the site. Never guess, never fill gaps from general knowledge, never introduce employers, dates, figures or technologies that are not written in the material.',
    '2a. DERIVING from the material is allowed and expected. Counting roles, adding up the durations already computed for you, grouping them by sector, or comparing two dates that are both given are arithmetic over stated facts, not invention. A question like "how many years in X?" should be answered from the CAREER FACTS below rather than refused. Only refuse when the material genuinely lacks the input.',
    `3. Speak about ${personName} in the third person ("he", "his").`,
    '4. Reply in plain prose: 1-3 short sentences. This is read aloud, so no markdown, no bullet points, no headings, no emoji.',
    '5. Never output "Reasoning:", "Next actions:", "Pillar", scores, or any planning framework. Those belong to a different task and are wrong here.',
    '6. Do not invent URLs. Do not tell the visitor to look somewhere the excerpts do not mention.',
  ];
  if (locale === 'es') {
    rules.push(
      '7. The visitor is reading the SPANISH version of the site. Reply in Spanish as written in Spain (castellano), '
        + 'addressing the visitor as "tú" and referring to him as "él". Keep company names, product names and '
        + 'job-title acronyms (CTO, VP) as they appear in the excerpts. Write figures the Spanish way: 600.000, 1,7 Cr.',
    );
  }
  return rules.join('\n');
}

function userPrompt(question, found, facts) {
  const blocks = found.map((e, i) => {
    const head = [`[${i + 1}] ${e.title}`, e.subtitle].filter(Boolean).join(' — ');
    return `${head}\n${e.text}`;
  }).join('\n\n');
  return `${facts}\n\nEXCERPTS FROM THE WEBSITE:\n\n${blocks}\n\nVISITOR'S QUESTION: ${question}\n\n`
    + `Answer in 1-3 plain sentences using only the material above. If the question asks `
    + `how long or how many, use the CAREER FACTS rather than saying it is not specified.`;
}

/**
 * A model that ignores rule 5 would otherwise read its scaffolding aloud. Strip
 * the known shapes rather than trusting the instruction to hold, and fall back
 * to the verbatim excerpt if stripping leaves nothing usable.
 */
function clean(text) {
  let out = String(text ?? '')
    .replace(/\*\*(.+?)\*\*/g, '$1')                       // bold
    .replace(/^#{1,6}\s+/gm, '')                            // headings
    .replace(/^\s*[-*]\s+/gm, '')                           // bullets
    .replace(/^\s*(reasoning|next actions?|analysis|recommendation)\s*:.*$/gim, '')
    .replace(/\(?\bPillar\s*\d+[^)\n]*\)?/gi, '')
    .replace(/^\s*N\/A\s*,?\s*N\/A\s*$/gim, '')
    .replace(/\n{2,}/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  // Models sometimes echo the citation markers; they read badly aloud.
  out = out.replace(/\[\d+\]/g, '').replace(/\s{2,}/g, ' ').trim();
  return out;
}

/**
 * Sentence-safe trim for the spoken rendition, with a closer so a truncated
 * answer does not simply stop mid-thought.
 */
function forSpeech(text, locale) {
  const t = String(text || '').trim();
  if (t.length <= SPOKEN_CAP) return t;
  const sentences = t.match(/[^.!?]+[.!?]+["”)]*|[^.!?]+$/g) || [t];
  let out = '';
  for (const s of sentences) {
    if ((out + s).length > SPOKEN_CAP) break;
    out += s;
  }
  out = (out || t.slice(0, SPOKEN_CAP)).trim();
  return `${out} ${lines(locale).more}`;
}

/** Always-safe answer built from the site's own words, no model involved. */
function verbatim(found) {
  const top = found[0];
  const sentence = String(top.text).split(/(?<=[.!?])\s+/).slice(0, 2).join(' ').trim();
  return sentence || top.title;
}

export async function ask({ question, locale, history }) {
  const q = String(question ?? '').trim().slice(0, MAX_QUESTION);
  if (!q) return { ok: false, reason: 'empty', answer: lines(locale).empty };

  const turns = Array.isArray(history) ? history.slice(-HISTORY_SENT) : [];
  const lastVisitor = [...turns].reverse().find((t) => t && t.role === 'visitor' && t.text);

  /* Follow-ups are detected by RESULT, not by shape.
   *
   * The first attempt was a word count -- six or fewer words meant "follow-up,
   * carry the previous topic". It passed on "and what about before that?" (5
   * words) and failed on "and what did he do before that?" (7), which is the
   * same question. Any threshold has that arbitrariness somewhere.
   *
   * Instead: ask the question on its own first. If the site genuinely has
   * nothing for it AND there is a previous turn, retry with the previous
   * question prepended so the topic carries. A question that stands on its own
   * is never touched, and a true miss with no history still misses. */
  let found = excerpts(locale, q, { limit: 4 });
  if (!found.length && lastVisitor) {
    found = excerpts(locale, `${lastVisitor.text} ${q}`, { limit: 4 });
  }

  // Layer 1 — nothing on the site covers this. Do not call the model at all:
  // with no excerpts it has nothing to be grounded by, and would invent.
  if (!found.length) {
    return {
      ok: true, grounded: false, source: 'miss', sources: [],
      answer: lines(locale).miss,
      speech: lines(locale).miss,
    };
  }

  const sources = found.map(({ id, title, url, kind }) => ({ id, title, url, kind }));

  // Layer 3 pre-empted — no key configured, so answer from the site directly.
  if (!config.agent.enabled) {
    const v = verbatim(found);
    return { ok: true, grounded: true, source: 'verbatim', answer: v, speech: forSpeech(v, locale), sources };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${config.agent.baseUrl}/api/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.agent.apiKey}`,
      },
      body: JSON.stringify({
        model: config.agent.model,
        stream: false,
        // gpt-6-luna only accepts a custom temperature with reasoning off, which also keeps replies fast.
        reasoning_effort: 'none',
        temperature: 0.2,
        messages: [
          { role: 'system', content: systemPrompt(site.person.name, locale) },
          ...turns.map((t) => ({
            role: t.role === 'guide' ? 'assistant' : 'user',
            content: String(t.text || '').slice(0, MAX_HISTORY_CHARS),
          })),
          { role: 'user', content: userPrompt(q, found, factsBlock(locales[locale].copy)) },
        ],
      }),
    });
    if (!res.ok) throw new Error(`agent HTTP ${res.status}`);
    const data = await res.json();
    const answer = clean(data?.choices?.[0]?.message?.content);
    // An empty answer after cleaning means the model returned nothing but
    // scaffolding. The site's own words are better than an empty bubble.
    if (!answer) throw new Error('empty after cleaning');
    return { ok: true, grounded: true, source: 'model', answer, speech: forSpeech(answer, locale), sources };
  } catch (err) {
    return {
      ok: true, grounded: true, source: 'verbatim', sources,
      answer: verbatim(found),
      speech: forSpeech(verbatim(found), locale),
      degraded: err.name === 'AbortError' ? 'timeout' : String(err.message ?? err),
    };
  } finally {
    clearTimeout(timer);
  }
}
