// Memória das mensagens dos grupos (fica SÓ no tablet, no arquivo memoria-grupos.json).
// Serve para: (1) achar se um produto já foi postado no grupo oficial e reaproveitar o texto;
//             (2) usar as mensagens dela como exemplo de estilo (emojis, tamanho, jeito de escrever).
import fs from 'node:fs';

const ARQ = 'memoria-grupos.json';
const MAXIMO = 8000;
let mem = null;
let timer = null;

function carregar() {
  if (!mem) {
    try { mem = JSON.parse(fs.readFileSync(ARQ, 'utf8')); } catch { mem = { msgs: [] }; }
    mem.ids = new Set(mem.msgs.map((m) => m.id));
  }
  return mem;
}

/** Salva na hora (usado no fim da importação). */
export function salvarAgora() {
  clearTimeout(timer);
  if (mem) fs.writeFileSync(ARQ, JSON.stringify({ msgs: mem.msgs }));
}

/** Nome usado para as mensagens que vieram do arquivo exportado do grupo oficial. */
export const CHAT_IMPORTADO = 'importado-grupo-oficial';

/**
 * Lê o arquivo de "Exportar conversa" do WhatsApp (iPhone ou Android) e devolve os posts.
 * Formatos: "[12/05/2026, 14:48:42] Nome: texto" ou "12/05/2026 14:48 - Nome: texto".
 */
export function lerExportacao(texto, apenasAutor = '') {
  const re = /^\u200e?\[?(\d{1,2})\/(\d{1,2})\/(\d{2,4}),? (\d{1,2}):(\d{2})(?::(\d{2}))?\]?(?: -)? ([^:\n]+): /gm;
  const marcas = [...texto.matchAll(re)];
  const posts = [];
  marcas.forEach((m, i) => {
    const fim = i + 1 < marcas.length ? marcas[i + 1].index : texto.length;
    const corpo = texto.slice(m.index + m[0].length, fim).replace(/\u200e?<Mensagem editada>/g, '').replace(/[\u200e\ufffc]/g, '').trim();
    const autor = m[7].trim();
    if (apenasAutor && !autor.toLowerCase().includes(apenasAutor.toLowerCase())) return;
    const ano = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const ts = Math.floor(new Date(ano, Number(m[2]) - 1, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6] || 0)).getTime() / 1000);
    posts.push({ id: `imp-${ts}-${i}`, ts, autor, texto: corpo });
  });
  return posts;
}

function salvarDepois() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    fs.writeFileSync(ARQ, JSON.stringify({ msgs: mem.msgs }));
  }, 2000);
}

/** Guarda uma mensagem de grupo (só as que parecem posts de oferta: texto mais longo). */
export function guardar({ chat, id, ts, texto }) {
  const m = carregar();
  if (!chat || !id || !texto || texto.length < 80 || m.ids.has(id)) return false;
  m.msgs.push({ chat, id, ts: Number(ts) || 0, texto });
  m.ids.add(id);
  if (m.msgs.length > MAXIMO) {
    m.msgs.sort((a, b) => a.ts - b.ts);
    m.msgs = m.msgs.slice(-MAXIMO);
    m.ids = new Set(m.msgs.map((x) => x.id));
  }
  salvarDepois();
  return true;
}

export function totalDoGrupo(chats) {
  const set = new Set(chats);
  return carregar().msgs.filter((m) => set.has(m.chat)).length;
}

const PARADAS = new Set([
  'com', 'para', 'por', 'sem', 'dos', 'das', 'uma', 'the', 'and', 'official', 'original', 'novo', 'nova',
  'kit', 'pele', 'caixa', 'versao', 'renewal', 'korea', 'coreia', 'coreano', 'skin', 'care',
]);

function limpar(t) {
  return String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function palavrasChave(nome) {
  return limpar(nome)
    .split(' ')
    .filter((w) => w.length > 2 && !PARADAS.has(w) && !/^\d+(ml|g|ea|x)?$/.test(w))
    .slice(0, 7);
}

/** Procura no grupo oficial a mensagem mais recente que fale do mesmo produto. */
export function buscarParecida(nomeProduto, chats) {
  const alvo = [...new Set(palavrasChave(nomeProduto))];
  if (alvo.length < 2) return null;
  const set = new Set(chats);
  const notas = [];
  for (const m of carregar().msgs) {
    if (!set.has(m.chat)) continue;
    const ps = new Set(limpar(m.texto.slice(0, 500)).split(' '));
    const comum = alvo.filter((w) => ps.has(w)).length;
    const nota = comum / alvo.length;
    if (comum >= 2 && nota >= 0.6) notas.push({ m, nota });
  }
  if (!notas.length) return null;
  // Entre os posts que batem quase tão bem quanto o melhor, fica com o MAIS RECENTE
  const melhor = Math.max(...notas.map((x) => x.nota));
  return notas.filter((x) => x.nota >= melhor - 0.15).sort((a, b) => b.m.ts - a.m.ts)[0].m;
}

/** Mensagens recentes dela no grupo oficial, para servir de exemplo de estilo. */
export function exemplosDeEstilo(chats, quantos = 5) {
  const set = new Set(chats);
  return carregar().msgs
    .filter((m) => set.has(m.chat) && /R\$/.test(m.texto) && m.texto.length > 150)
    .sort((a, b) => a.ts - b.ts)
    .slice(-quantos)
    .map((m) => m.texto.slice(0, 1200));
}

/** Acha um post dela que contenha esse link (ex.: link de afiliada de um post antigo). */
export function buscarPorLink(link, chats) {
  const base = String(link || '').split('?')[0].replace(/\/+$/, '');
  if (!base) return null;
  const set = new Set(chats);
  const achados = carregar().msgs.filter((m) => set.has(m.chat) && m.texto.includes(base));
  return achados.sort((a, b) => b.ts - a.ts)[0] || null;
}

/** Tenta tirar o nome do produto de um post dela (linha com coração + *Nome*). */
export function nomeDoProdutoNoPost(texto) {
  const linhas = String(texto || '').split('\n').map((l) => l.trim()).filter(Boolean);
  // 1º: linha que começa com coração (é como ela escreve o nome do produto)
  for (const l of linhas) {
    const m = l.match(/^(?:❤️|🧡|💛|💚|💙|🩵|💜|🖤|🤍|🤎|🩷|💗|💖|💕|💞|💓|💝|♥️)\s*\*([^*]{4,120})\*/u);
    if (m) return m[1].trim();
  }
  for (const l of linhas.slice(1)) {
    const m = l.match(/^[^\w*]{0,6}\*([^*]{6,120})\*\s*$/u);
    if (m && !/R\$|link|ativos|ideal|por:/i.test(m[1])) return m[1].trim();
  }
  return null;
}

/** Valor em reais de um texto tipo "R$ 1.234,56" ou "R$ 87". */
function valor(t) {
  const m = String(t).match(/R\$\s*([\d.]+(?:,\d{1,2})?)/);
  return m ? Number(m[1].replace(/\./g, '').replace(',', '.')) : NaN;
}

/**
 * Menor preço que ela já postou para esse produto nos últimos `dias` dias (no grupo oficial).
 * Usa o preço "normal" (cartão) do post: linha 💳 se existir, senão a linha do "Por".
 */
export function precoPostado(nomeProduto, chats, dias = 120) {
  const alvo = [...new Set(palavrasChave(nomeProduto))];
  if (alvo.length < 2) return null;
  const set = new Set(chats);
  const desde = Date.now() / 1000 - dias * 86400;
  let menor = null;
  for (const m of carregar().msgs) {
    if (!set.has(m.chat) || m.ts < desde) continue;
    const ps = new Set(limpar(m.texto.slice(0, 500)).split(' '));
    const comum = alvo.filter((w) => ps.has(w)).length;
    if (comum < 2 || comum / alvo.length < 0.6) continue;
    const linhas = m.texto.split('\n');
    const cartao = linhas.find((l) => /💳/.test(l) && /R\$/.test(l));
    const por = linhas.find((l) => /por/i.test(l) && /R\$/.test(l));
    const v = valor(cartao || por || '');
    if (v > 0 && (menor === null || v < menor)) menor = v;
  }
  return menor;
}

/** Desconto típico do Pix nos posts dela (posts com linha do Pix e linha 💳 do cartão). Devolve % ou null. */
export function descontoPixDoHistorico(chats) {
  const set = new Set(chats);
  const razoes = [];
  for (const m of carregar().msgs) {
    if (!set.has(m.chat)) continue;
    const linhas = m.texto.split('\n');
    const pix = valor(linhas.find((l) => /pix/i.test(l) && /R\$/.test(l)) || '');
    const cartao = valor(linhas.find((l) => /💳/.test(l) && /R\$/.test(l)) || '');
    if (pix > 0 && cartao > 0) {
      const r = pix / cartao;
      if (r >= 0.8 && r < 0.995) razoes.push(r);
    }
  }
  if (razoes.length < 5) return null;
  razoes.sort((a, b) => a - b);
  return Math.round((1 - razoes[Math.floor(razoes.length / 2)]) * 1000) / 10;
}
