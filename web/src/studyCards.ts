// Rotating cards for the Chat empty state: one random tip, fun fact,
// or quote about learning, knowledge, self-improvement, and
// motivation. Fully local and curated — nothing is fetched. Quotes
// are real, widely documented attributions; facts are established
// learning/brain science, phrased conservatively. Indonesian quote
// texts are translations of the English originals (same authors).
import type { Lang } from './i18n'

export type InsightKind = 'tip' | 'fact' | 'quote'
export interface Insight {
  kind: InsightKind
  text: string
  author?: string
}

const TIPS: Record<Lang, string[]> = {
  id: [
    'Belajar dalam sprint fokus 25 menit dengan jeda 5 menit (teknik Pomodoro).',
    'Uji dirimu, jangan hanya membaca ulang: tutup buku dan ucapkan kembali isinya dengan lantang.',
    'Ulangi materi baru dalam 24 jam, lalu beberapa hari kemudian. Pengulangan berjarak mengalahkan belajar semalam suntuk.',
    'Ajarkan yang baru kamu pelajari ke orang lain, atau ke murid khayalan. Celah pemahaman langsung terlihat.',
    'Siapkan satu catatan khusus "bagian yang masih kabur": tulis yang membingungkan, lalu cari jawabannya di sesi berikutnya.',
    'Taruh ponsel di ruangan lain saat belajar; ponsel yang diam di dekatmu pun menyedot fokus.',
    'Kerjakan tugas tersulit lebih dulu, selagi perhatianmu masih segar.',
    'Akhiri setiap sesi dengan tiga baris: yang kupelajari, yang membingungkanku, dan langkahku berikutnya.',
    'Tidur sebelum ujian lebih berharga daripada satu jam ekstra belajar tengah malam.',
    'Belajarlah di tempat dan jam yang sama setiap hari; isyarat rutin memberi tahu otakmu bahwa ini waktu fokus.',
    'Jelaskan sebuah ide dengan kata-kata sesederhana mungkin. Kalau belum bisa, berarti kamu belum benar-benar paham (teknik Feynman).',
    'Pecah tujuan besar menjadi langkah terkecil yang bisa selesai dalam sepuluh menit.',
  ],
  en: [
    'Study in 25-minute focus sprints with 5-minute breaks (the Pomodoro technique).',
    'Quiz yourself instead of re-reading: close the book and recall the material out loud.',
    'Review new material within 24 hours, then again a few days later. Spaced repetition beats cramming.',
    'Teach what you just learned to someone else, or to an imaginary student. The gaps show up instantly.',
    'Keep one notebook for muddy points: write down what confuses you, then hunt the answer next session.',
    'Put your phone in another room while studying; even a silent phone nearby drains focus.',
    'Start with the hardest task first, while your attention is fresh.',
    'End each session with three lines: what I learned, what confused me, and what I will do next.',
    'Sleep before an exam matters more than one extra hour of late-night cramming.',
    'Work in the same place at the same time every day; a routine cue tells your brain it is focus time.',
    'Explain an idea in the simplest words you can. If you cannot, you do not understand it yet (the Feynman technique).',
    'Break big goals into the smallest next step you can finish in ten minutes.',
  ],
}

const FACTS: Record<Lang, string[]> = {
  id: [
    'Otakmu memiliki sekitar 86 miliar neuron yang terhubung oleh triliunan sinapsis.',
    'Tidur membantu mengunci ingatan: saat tidur, otak memutar ulang dan memperkuat yang kamu pelajari siang harinya.',
    'Kurva lupa itu curam: tanpa pengulangan, kamu bisa kehilangan separuh materi baru dalam waktu satu jam.',
    'Menguji diri sendiri (latihan mengingat) memperkuat ingatan lebih baik daripada membaca ulang.',
    'Otakmu memakai sekitar 20% energi tubuh, padahal beratnya hanya sekitar 2% dari berat badan.',
    'Menyebar sesi belajar ke beberapa hari menghasilkan ingatan jangka panjang yang lebih kuat daripada memadatkannya dalam satu duduk.',
    'Olahraga aerobik rutin menumbuhkan hipokampus, wilayah otak yang berperan penting dalam belajar dan ingatan.',
    '"Memori otot" itu nyata secara neurosains: latihan berulang memindahkan kendali ke sirkuit otak yang lebih cepat dan otomatis.',
    'Rasa ingin tahu mempersiapkan otak: saat kamu penasaran pada suatu topik, detail tak terkait pun ikut lebih mudah diingat.',
    'Menulis catatan dengan tangan cenderung memaksamu merangkum dengan kata-kata sendiri, dan itu memperdalam pemahaman dibanding mengetik kata per kata.',
  ],
  en: [
    'Your brain has about 86 billion neurons, connected by trillions of synapses.',
    'Sleep helps lock in memories: your brain replays and strengthens what you learned during the day.',
    'The forgetting curve is steep: without review, you can lose half of new material within an hour.',
    'Testing yourself on material (retrieval practice) strengthens memory more than re-reading it.',
    'Your brain uses about 20% of your body\'s energy, despite being only about 2% of its weight.',
    'Spacing study sessions over days produces stronger long-term memory than cramming them into one sitting.',
    'Regular aerobic exercise grows the hippocampus, the brain region central to learning and memory.',
    '"Muscle memory" is real neuroscience: repeated practice shifts control to faster, automatic brain circuits.',
    'Curiosity primes the brain: when you are curious about a topic, you remember unrelated details better too.',
    'Writing notes by hand tends to force summarising in your own words, which deepens understanding compared to verbatim typing.',
  ],
}

const QUOTES: Record<Lang, Array<{ text: string; author: string }>> = {
  id: [
    { text: 'Pendidikan adalah senjata paling ampuh yang bisa kamu gunakan untuk mengubah dunia.', author: 'Nelson Mandela' },
    { text: 'Hiduplah seolah kamu akan mati besok. Belajarlah seolah kamu akan hidup selamanya.', author: 'Mahatma Gandhi' },
    { text: 'Investasi pada pengetahuan memberikan bunga yang terbaik.', author: 'Benjamin Franklin' },
    { text: 'Belajar tidak pernah melelahkan pikiran.', author: 'Leonardo da Vinci' },
    { text: 'Satu-satunya kebijaksanaan sejati adalah mengetahui bahwa kamu tidak tahu apa-apa.', author: 'Socrates' },
    { text: 'Aku tidak gagal. Aku hanya menemukan 10.000 cara yang tidak berhasil.', author: 'Thomas A. Edison' },
    { text: 'Siapa pun yang berhenti belajar akan menjadi tua, entah pada usia dua puluh atau delapan puluh.', author: 'Henry Ford' },
    { text: 'Semakin banyak kamu membaca, semakin banyak hal yang kamu tahu. Semakin banyak kamu belajar, semakin banyak tempat yang akan kamu datangi.', author: 'Dr. Seuss' },
    { text: 'Pelajari dengan sungguh-sungguh hal yang paling menarik minatmu, dengan cara yang paling berani dan orisinal yang kamu bisa.', author: 'Richard Feynman' },
    { text: 'Ahli dalam hal apa pun dulunya adalah seorang pemula.', author: 'Helen Hayes' },
  ],
  en: [
    { text: 'Education is the most powerful weapon which you can use to change the world.', author: 'Nelson Mandela' },
    { text: 'Live as if you were to die tomorrow. Learn as if you were to live forever.', author: 'Mahatma Gandhi' },
    { text: 'An investment in knowledge pays the best interest.', author: 'Benjamin Franklin' },
    { text: 'Learning never exhausts the mind.', author: 'Leonardo da Vinci' },
    { text: 'The only true wisdom is in knowing you know nothing.', author: 'Socrates' },
    { text: 'I have not failed. I\'ve just found 10,000 ways that won\'t work.', author: 'Thomas A. Edison' },
    { text: 'Anyone who stops learning is old, whether at twenty or eighty.', author: 'Henry Ford' },
    { text: 'The more that you read, the more things you will know. The more that you learn, the more places you\'ll go.', author: 'Dr. Seuss' },
    { text: 'Study hard what interests you the most in the most undisciplined, irreverent and original manner possible.', author: 'Richard Feynman' },
    { text: 'The expert in anything was once a beginner.', author: 'Helen Hayes' },
  ],
}

function pool(lang: Lang): Insight[] {
  return [
    ...TIPS[lang].map((text): Insight => ({ kind: 'tip', text })),
    ...FACTS[lang].map((text): Insight => ({ kind: 'fact', text })),
    ...QUOTES[lang].map((q): Insight => ({ kind: 'quote', text: q.text, author: q.author })),
  ]
}

// One random card; pass the current one to avoid an immediate repeat
// when the user hits "shuffle".
export function pickInsight(lang: Lang, avoid?: Insight | null): Insight {
  const items = pool(lang)
  let next = items[Math.floor(Math.random() * items.length)]
  if (avoid && items.length > 1) {
    let guard = 0
    while (next.text === avoid.text && guard++ < 8) {
      next = items[Math.floor(Math.random() * items.length)]
    }
  }
  return next
}
