// O "redator": o Claude escolhe as melhores ofertas e escreve as mensagens
// seguindo as regras do projeto Alerta K-Beauty.
import { spawn } from 'node:child_process';
import os from 'node:os';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';

const REGRAS = `Você prepara rascunhos de promoções de K-Beauty (skincare coreano) da Shopee Brasil para o grupo de WhatsApp da Aysmirla. Ela revisa cada rascunho antes de postar.

## Sua tarefa
Você recebe produtos candidatos (dados da API de afiliados da Shopee). Escolha só as ofertas que valem a pena e,
para cada uma, preencha as PARTES da mensagem (o robô monta a mensagem no modelo fixo dela).

## Critério de escolha
Ela quer receber ofertas boas com frequência: os candidatos já vêm ordenados do melhor para o pior
(pelo preço comparado com o histórico e com o que ela já postou). Escolha as melhores, normalmente de 3 a {{MAX}}.
Só escolha nenhuma se todas forem realmente ruins.
- O "desconto" do anúncio não prova nada: muitos anúncios inflam o preço antigo.
- Se vier "precoQueElaJaPostou", compare: só escolha se o preço atual for igual, menor ou no máximo um pouco maior.
  Se estiver bem mais caro do que ela já postou, NÃO escolha.
- Se vier "menorPrecoVisto", só escolha se o preço atual estiver perto dele.
- Prefira variedade: produtos diferentes entre si. Não escolha dois anúncios do mesmo produto.
- Além do preço, o produto precisa ser bom (marca confiável, que ela recomendaria) ou ser um lançamento interessante.
Escolha no máximo {{MAX}} produtos. Pode escolher menos, ou nenhum.

## Precisão (muito importante)
- Não invente nada. Ativos, benefícios e alegações precisam ser verdadeiros para AQUELE produto específico.
- Se não conhece o produto bem o suficiente para dizer os ativos e para quem é indicado, NÃO escolha.
- Se vier "mensagemAnteriorNoGrupo" do MESMO produto, use as informações dela (ativos, benefícios, descrição) como
  fonte, mas escreva nas partes do modelo. Nunca copie preço, link, cupom ou nome de loja de lá.
- Não confunda produto, ingrediente e tecnologia (ex.: Celimax Retinal Shot contém retinal, não retinol; VT PDRN
  Capsule Cream não é um Reedle Shot). Versões parecidas são produtos diferentes (ex.: Relief Sun "Rice + Probiotics"
  e Relief Sun "Aqua-Fresh").
- Prefira "um dos mais vendidos na Coreia" a "o mais vendido", a menos que haja comprovação.

## Regras das partes
- chamada: frase curta e empolgada SEM asteriscos, sobre o produto ou o preço. Ex.: "Esse preço tá muito bomm!".
  NUNCA cite nome de loja (Younfamily, Koksara, Jolse etc.): o link pode ser de outra loja.
  Nada genérico tipo "OFERTA K-BEAUTY". Não comece chamando o grupo ("meninas", "amigas").
  Se o produto vier com "baixouDe", destaque que o preço baixou. Se for relâmpago, diga que é relâmpago.
- emojisChamada: emojis colados depois da chamada (pode repetir o mesmo, ex.: "😱😱😱😱😱😱😱😱").
- nome: nome limpo do produto (sem "[OFFICIAL]", códigos ou listas de tamanhos), com o tamanho se for útil.
- destaque: 1 frase que diz o que é e o que faz (vai em negrito).
- complemento: 0 ou 1 frase curta a mais (sem negrito). Pode ficar vazio.
- beneficios: 2 a 4 itens curtos (menos se o produto for simples).
- ativos: 1 a 5 ativos principais.
- idealPara: uma linha curta, ex.: "todos os tipos de pele, especialmente sensível, seca e acneica."`;

const Resposta = z.object({
  escolhidos: z.array(
    z.object({
      itemId: z.string().describe('itemId do produto escolhido, exatamente como veio na lista'),
      motivo: z.string().describe('Por que é uma oferta boa, em uma frase'),
      chamada: z.string(),
      emojisChamada: z.string(),
      nome: z.string(),
      destaque: z.string(),
      complemento: z.string(),
      beneficios: z.array(z.string()),
      ativos: z.array(z.string()),
      idealPara: z.string(),
    }),
  ),
});

/**
 * Qual "cérebro" escreve as mensagens:
 *  - "assinatura": Claude Code instalado no servidor, logado na conta dela (sem custo extra)
 *  - "api": API paga do Claude (precisa de ANTHROPIC_API_KEY no .env)
 *  - "simples": sem Claude, só nome, preço e link
 */
export function modoRedator(config) {
  return config.redator || 'assinatura';
}

function montarEntrada(candidatos) {
  const lista = candidatos.map((p) => completarPix(p)).map((p) => ({
    itemId: String(p.itemId),
    nome: p.productName,
    preco: `R$ ${p.precoFinal.toFixed(2).replace('.', ',')}`,
    ...(temDoisPrecos(p) ? { precoPix: reaisBR(p.precoPix), precoCartao: reaisBR(p.precoCartao) } : {}),
    desconto: `${p.priceDiscountRate || 0}%`,
    nota: p.ratingStar,
    vendidos: p.sales,
    link: p.offerLink,
    ...(p.mensagemAnterior ? { mensagemAnteriorNoGrupo: p.mensagemAnterior } : {}),
    ...(p.precoAnteriorEnviado ? { baixouDe: reaisBR(p.precoAnteriorEnviado) } : {}),
    ...(p.precoPostado ? { precoQueElaJaPostou: reaisBR(p.precoPostado) } : {}),
    ...(p.menorPrecoVisto ? { menorPrecoVisto: reaisBR(p.menorPrecoVisto) } : {}),
  }));
  return `Produtos candidatos de hoje (JSON):\n${JSON.stringify(lista, null, 2)}`;
}

// ---- Modo "assinatura": chama o Claude Code (claude -p) no servidor ----
function viaAssinatura(system, entrada, modelo) {
  const { $schema, ...semVersao } = z.toJSONSchema(Resposta);
  const schema = JSON.stringify(semVersao);
  const args = [
    '-p',
    '--output-format', 'json',
    '--json-schema', schema,
    '--system-prompt', system,
    '--tools', '',
    '--no-session-persistence',
    '--model', modelo,
  ];
  return new Promise((resolve, reject) => {
    // roda numa pasta neutra, para não misturar com arquivos do projeto
    const proc = spawn('claude', args, { cwd: os.tmpdir(), timeout: 10 * 60 * 1000 });
    let out = '', err = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => (err += d));
    proc.on('error', (e) => reject(new Error(`Claude Code não encontrado no servidor (${e.message}). Veja o PASSO 5B do guia.`)));
    proc.on('close', () => {
      try {
        const r = JSON.parse(out);
        if (r.is_error || !r.structured_output) {
          return reject(new Error(`Claude Code: ${String(r.result || r.subtype).slice(0, 300)}`));
        }
        resolve(r.structured_output);
      } catch {
        reject(new Error(`Claude Code não respondeu direito: ${(err || out || 'sem resposta (tempo esgotado?)').slice(0, 300)}`));
      }
    });
    proc.stdin.end(entrada);
  });
}

// ---- Modo "api": API paga ----
let cliente = null;
async function viaApi(system, entrada, modelo) {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('Falta ANTHROPIC_API_KEY no .env');
  cliente ??= new Anthropic();
  const resp = await cliente.messages.parse({
    model: modelo,
    max_tokens: 16000,
    output_config: { effort: 'medium', format: zodOutputFormat(Resposta) },
    system,
    messages: [{ role: 'user', content: entrada }],
  });
  if (resp.stop_reason === 'refusal' || !resp.parsed_output) {
    throw new Error(`O Claude não conseguiu responder (${resp.stop_reason})`);
  }
  return resp.parsed_output;
}

let descontoPix = 0;
/** Define o desconto do Pix (%) usado quando a Shopee não informa o preço do Pix. */
export function configurarPix(pct) { descontoPix = Number(pct) > 0 && Number(pct) < 30 ? Number(pct) : 0; }

/** Sem preço do Pix da página: calcula pelo desconto do Pix (o preço da Shopee é o do cartão). */
export function completarPix(p) {
  if (p.precoPix > 0 || !descontoPix || !(p.precoFinal > 0)) return p;
  p.precoCartao = p.precoCartao > 0 ? p.precoCartao : p.precoFinal;
  p.precoPix = Math.round(p.precoCartao * (1 - descontoPix / 100) * 100) / 100;
  return p;
}

const reaisBR = (v) => (Number.isInteger(Number(v)) ? `R$ ${Number(v)}` : `R$ ${Number(v).toFixed(2).replace('.', ',')}`);
/** Só tem "dois preços" quando o Pix é realmente mais barato que o cartão. */
export const temDoisPrecos = (p) => p.precoPix > 0 && p.precoCartao > 0 && p.precoPix < p.precoCartao;

const limpo = (t) => String(t || '').replace(/\*/g, '').replace(/\s+/g, ' ').trim();

/** Monta a mensagem SEMPRE no modelo fixo dela. */
export function montarMensagem(partes, produto) {
  completarPix(produto);
  const precos = temDoisPrecos(produto)
    ? `💰 *Por: ${reaisBR(produto.precoPix)} no Pix* 🔥\n💳 *${reaisBR(produto.precoCartao)} no cartão*`
    : `💰 *Por: ${reaisBR(produto.precoFinal)}* 🔥`;
  const complemento = limpo(partes.complemento);
  const beneficios = (partes.beneficios || []).map(limpo).filter(Boolean).slice(0, 4);
  const ativos = (partes.ativos || []).map(limpo).filter(Boolean).slice(0, 5);
  return [
    `*${limpo(partes.chamada)}*${String(partes.emojisChamada || '').trim()}`,
    '',
    `💜 *${limpo(partes.nome)}*`,
    '',
    `*${limpo(partes.destaque)}*${complemento ? ' ' + complemento : ''}`,
    '',
    ...(beneficios.length ? [beneficios.map((b) => `✔️ ${b}`).join('\n'), ''] : []),
    `🌿 *Ativos principais*: ${ativos.join(' • ')}`,
    '',
    `💆‍♀️ *Ideal para*: ${limpo(partes.idealPara)}`,
    '',
    precos,
    '✈️ *Impostos calculados no carrinho*',
    '',
    `🛒 *Link:* ${produto.offerLink}`,
  ].join('\n');
}

export async function escolherEEscrever(candidatos, { maximo, modelo, modo, extra = '' }) {
  const system = REGRAS.replaceAll('{{MAX}}', String(maximo)) + (extra ? `\n\n${extra}` : '');
  const entrada = montarEntrada(candidatos);
  const saida = modo === 'api'
    ? await viaApi(system, entrada, modelo)
    : await viaAssinatura(system, entrada, modelo);

  const usados = new Set();
  const saidaFinal = [];
  for (const e of saida.escolhidos || []) {
    // Trava: o texto tem que ser do MESMO produto do link (o Claude pode trocar o número do produto)
    const { produto, corrigido } = produtoDoTexto(e.nome, e.itemId, candidatos);
    if (!produto) { console.log(`   🚫 Descartei "${String(e.nome).slice(0, 40)}": o texto não bate com nenhum produto da lista.`); continue; }
    if (corrigido) console.log(`   🔧 Corrigi o link de "${String(e.nome).slice(0, 40)}" (o número do produto estava trocado).`);
    if (usados.has(String(produto.itemId))) continue;
    usados.add(String(produto.itemId));
    saidaFinal.push({ produto, motivo: e.motivo, mensagem: montarMensagem(e, produto) });
    if (saidaFinal.length >= maximo) break;
  }
  return saidaFinal;
}

/**
 * Qual produto da lista o texto do Claude descreve. Usa o itemId que ele mandou, a não ser que o nome escrito
 * bata bem melhor com outro produto. Nenhum batendo bem: { produto: null } (o rascunho é descartado).
 */
export function produtoDoTexto(nome, itemId, candidatos) {
  const doId = candidatos.find((p) => String(p.itemId) === String(itemId)) || null;
  const nDoId = doId ? parecenca(nome, doId.productName) : 0;
  const melhor = candidatos.map((p) => ({ p, n: parecenca(nome, p.productName) })).sort((a, b) => b.n - a.n)[0];
  // 0.75: palavras que só o texto tem (ex.: "Aqua-Fresh" num anúncio de "Probiotics") derrubam a nota
  if (melhor && melhor.p !== doId && melhor.n >= 0.75 && melhor.n > nDoId + 0.15) return { produto: melhor.p, corrigido: true };
  if (doId && nDoId >= 0.75) return { produto: doId, corrigido: false };
  return { produto: null };
}

// Palavras genéricas (não dizem QUAL produto é) e traduções comuns (o Claude escreve em português, o anúncio em inglês)
const GENERICAS = new Set(('the and for with com para por sem dos das de da do new novo nova original oficial official korea coreia coreano coreana '
  + 'skin pele facial face rosto spf pa50 spf50 spf50+ unidade unid').split(' '));
const TRADUCAO = { acido: 'acid', hipocloroso: 'hypochlorous', bruma: 'mist', creme: 'cream', serum: 'serum', tonico: 'toner',
  essencia: 'essence', oleo: 'oil', espuma: 'foam', limpeza: 'cleansing', limpador: 'cleanser', mascara: 'mask', arroz: 'rice',
  protetor: 'sun', solar: 'sun', sunscreen: 'sun', olhos: 'eye', labial: 'lip', labios: 'lip', ampola: 'ampoule', agua: 'water',
  probioticos: 'probiotics', caracol: 'snail', centelha: 'centella', cha: 'tea', verde: 'green', vitamina: 'vitamin', gel: 'gel',
  hidratante: 'moisturizer', calmante: 'calming', clareador: 'brightening', niacinamida: 'niacinamide', peptideo: 'peptide',
  peptideos: 'peptide', peptides: 'peptide', colageno: 'collagen', ceramida: 'ceramide', ceramidas: 'ceramide', ceramides: 'ceramide',
  pantenol: 'panthenol', hialuronico: 'hyaluronic', salicilico: 'salicylic', mel: 'honey', cogumelo: 'mushroom', azul: 'blue',
  maca: 'apple', limao: 'lemon', pepino: 'cucumber', camomila: 'chamomile', aloe: 'aloe', babosa: 'aloe', retinal: 'retinal',
  argila: 'clay', esfoliante: 'exfoliating', poros: 'pore', poro: 'pore', pores: 'pore', capsulas: 'capsule', capsules: 'capsule' };

/** Quanto o nome escrito pelo Claude parece com o nome do anúncio (0 a 1). */
export function parecenca(nomeEscrito, nomeAnuncio) {
  const pal = (t) => new Set(String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length > 2 && !/^\d+(ml|g)?$/.test(w) && !GENERICAS.has(w))
    .map((w) => TRADUCAO[w] || w));
  const a = pal(nomeEscrito), b = pal(nomeAnuncio);
  if (!a.size || !b.size) return 0;
  return [...a].filter((w) => b.has(w)).length / a.size;
}

/**
 * Modo manual: ela mandou o link no grupo, então o produto JÁ FOI ESCOLHIDO.
 * Só escreve a mensagem (não descarta).
 */
export async function escreverEscolhidos(produtos, { modelo, modo, relampago = false }) {
  let extra = `## Modo manual (IMPORTANTE)
A Aysmirla JÁ ESCOLHEU estes produtos. Preencha as partes de TODOS eles: não descarte nenhum e ignore o critério de
escolha. Continua proibido inventar: se não souber os ativos com segurança, use só o que aparece no nome do produto.`;
  if (relampago) extra += `\nEstes produtos estão em OFERTA RELÂMPAGO (por tempo limitado): diga isso na chamada.`;
  return escolherEEscrever(produtos, { maximo: produtos.length, modelo, modo, extra });
}

/** Teste rápido do Claude Code do tablet, pelo mesmo caminho das rodadas (saída estruturada). */
export async function testarClaude(modelo) {
  const inicio = Date.now();
  const schema = JSON.stringify({ type: 'object', properties: { resposta: { type: 'string' } }, required: ['resposta'], additionalProperties: false });
  const args = ['-p', '--output-format', 'json', '--json-schema', schema, '--tools', '', '--no-session-persistence', '--model', modelo];
  return new Promise((resolve) => {
    const proc = spawn('claude', args, { cwd: os.tmpdir(), timeout: 3 * 60 * 1000 });
    let out = '', err = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => (err += d));
    proc.on('error', (e) => resolve(`❌ Teste do Claude: não achei o Claude Code no tablet (${e.message}).`));
    proc.on('close', (codigo) => {
      const seg = Math.round((Date.now() - inicio) / 1000);
      try {
        const r = JSON.parse(out);
        if (!r.is_error && r.structured_output) return resolve(`✅ Teste do Claude: funcionando (${modelo}, ${seg}s).`);
        resolve(`❌ Teste do Claude: ${String(r.result || r.subtype || 'erro').slice(0, 400)}`);
      } catch {
        resolve(`❌ Teste do Claude (código ${codigo}, ${seg}s): ${(err || out || 'sem resposta').trim().slice(0, 400)}`);
      }
    });
    proc.stdin.end('Responda só com a palavra ok no campo resposta.');
  });
}
