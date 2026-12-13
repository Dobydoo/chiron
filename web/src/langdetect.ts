

const ARABIC = /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/
const PERSIAN_CHARS = /[پچگژ]/
const URDU_CHARS = /[ٹڈڑھے]/
const CYRILLIC = /[\u0400-\u04FF]/
const UKRAINIAN_CHARS = /[\u0456\u0457\u0454\u0491\u0406\u0407\u0404\u0490]/
const DEVANAGARI = /[\u0900-\u097F]/
const MARATHI_CHARS = /[\u0933]/
const KANA = /[\u3040-\u30FF]/
const HANGUL = /[\uAC00-\uD7AF]/
const HAN = /[\u4E00-\u9FFF]/
const BENGALI = /[\u0980-\u09FF]/
const TAMIL = /[\u0B80-\u0BFF]/
const TELUGU = /[\u0C00-\u0C7F]/
const THAI = /[\u0E00-\u0E7F]/
const GREEK = /[\u0370-\u03FF]/
const HEBREW = /[\u0590-\u05FF]/

function detectByScript(text: string): string | null {
  if (KANA.test(text)) return 'ja'
  if (HANGUL.test(text)) return 'ko'
  if (ARABIC.test(text)) {
    if (URDU_CHARS.test(text)) return 'ur'
    if (PERSIAN_CHARS.test(text)) return 'fa'
    return 'ar'
  }
  if (CYRILLIC.test(text)) return UKRAINIAN_CHARS.test(text) ? 'uk' : 'ru'
  if (DEVANAGARI.test(text)) return MARATHI_CHARS.test(text) ? 'mr' : 'hi'
  if (BENGALI.test(text)) return 'bn'
  if (TAMIL.test(text)) return 'ta'
  if (TELUGU.test(text)) return 'te'
  if (THAI.test(text)) return 'th'
  if (GREEK.test(text)) return 'el'
  if (HEBREW.test(text)) return 'he'
  if (HAN.test(text)) return 'zh'
  return null
}

const STOPWORDS: Record<string, string[]> = {
  en: ['the', 'is', 'are', 'and', 'what', 'how', 'why', 'please', 'explain', 'me', 'you', 'this', 'that', 'with', 'for', 'can', 'tell', 'about', 'does', 'do', 'in', 'of', 'to'],
  id: ['yang', 'dan', 'adalah', 'apa', 'bagaimana', 'mengapa', 'tolong', 'jelaskan', 'saya', 'kamu', 'ini', 'itu', 'dengan', 'untuk', 'bisa', 'dari', 'tidak', 'akan', 'di', 'ke', 'ada', 'cara'],
  es: ['el', 'la', 'los', 'las', 'qué', 'cómo', 'por', 'favor', 'explica', 'es', 'son', 'y', 'de', 'que', 'en', 'un', 'una', 'para', 'con', 'me', 'qué es'],
  pt: ['o', 'a', 'os', 'as', 'que', 'como', 'por', 'favor', 'explica', 'é', 'são', 'e', 'de', 'um', 'uma', 'para', 'com', 'não', 'me'],
  fr: ['le', 'la', 'les', 'des', 'est', 'sont', 'et', 'de', 'que', 'quoi', 'comment', 'pourquoi', 'explique', 'je', 'vous', 'pour', 'avec', 'un', 'une', 'au', 'aux'],
  de: ['der', 'die', 'das', 'ist', 'sind', 'und', 'was', 'wie', 'warum', 'bitte', 'erkläre', 'erklären', 'ich', 'du', 'mit', 'für', 'ein', 'eine', 'nicht', 'den', 'dem', 'zu'],
  it: ['il', 'lo', 'gli', 'le', 'è', 'sono', 'e', 'di', 'che', 'cosa', 'come', 'perché', 'per', 'favore', 'spiega', 'con', 'un', 'una', 'non', 'mi'],
  nl: ['de', 'het', 'een', 'is', 'zijn', 'en', 'wat', 'hoe', 'waarom', 'leg', 'uit', 'alsjeblieft', 'ik', 'je', 'met', 'voor', 'niet', 'van', 'aan'],
  tr: ['ne', 'nasıl', 'neden', 've', 'bir', 'bu', 'şu', 'için', 'lütfen', 'açıkla', 'nedir', 'mı', 'mi', 'çok', 'gibi', 'ben', 'sen', 'ile', 'da', 'de'],
  vi: ['là', 'và', 'của', 'gì', 'tại', 'sao', 'như', 'thế', 'nào', 'hãy', 'giải', 'thích', 'tôi', 'bạn', 'không', 'có', 'được', 'cho', 'trong', 'này'],
  pl: ['co', 'jak', 'dlaczego', 'jest', 'są', 'i', 'oraz', 'proszę', 'wyjaśnij', 'nie', 'się', 'to', 'w', 'na', 'z', 'do', 'czy', 'mi'],
  sv: ['vad', 'hur', 'varför', 'är', 'och', 'det', 'den', 'snälla', 'förklara', 'jag', 'du', 'med', 'för', 'inte', 'en', 'ett', 'att', 'på'],
  sw: ['ni', 'na', 'ya', 'wa', 'kwa', 'nini', 'jinsi', 'gani', 'tafadhali', 'eleza', 'mimi', 'wewe', 'hii', 'hiyo', 'siyo', 'katika', 'kama', 'zaidi'],
}

const CHAR_BONUS: Array<[RegExp, string, number]> = [
  [/ñ/, 'es', 3],
  [/[ãõ]/, 'pt', 3],
  [/ß/, 'de', 3],
  [/[şğı]/, 'tr', 3],
  [/[ăâđêôơư]/, 'vi', 3],
  [/[łżźćń]/, 'pl', 3],
  [/å/, 'sv', 2],
  [/[äöü]/, 'de', 2],
  [/ç/, 'tr', 1],
  [/ç/, 'pt', 1],
  [/ç/, 'fr', 1],
]

export function detectLanguage(raw: string): string | null {
  const text = (raw ?? '').trim()
  if (!text) return null
  const byScript = detectByScript(text)
  if (byScript) return byScript

  const lower = text.toLocaleLowerCase()
  const tokens = lower.split(/[^\p{L}]+/u).filter(Boolean)
  if (tokens.length < 2) return null

  const scores = new Map<string, number>()
  const tokenSet = new Set(tokens)
  for (const [lang, words] of Object.entries(STOPWORDS)) {
    let score = 0
    for (const w of words) {
      if (!w.includes(' ') && tokenSet.has(w)) score += 1
    }
    if (score > 0) scores.set(lang, score)
  }
  for (const [re, lang, bonus] of CHAR_BONUS) {
    if (re.test(lower)) scores.set(lang, (scores.get(lang) ?? 0) + bonus)
  }

  let best: string | null = null
  let bestScore = 0
  let secondScore = 0
  for (const [lang, score] of scores) {
    if (score > bestScore) { secondScore = bestScore; bestScore = score; best = lang }
    else if (score > secondScore) { secondScore = score }
  }

  if (best && bestScore >= 2 && bestScore > secondScore) return best
  return null
}
