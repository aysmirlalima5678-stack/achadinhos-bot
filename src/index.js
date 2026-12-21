// Robô Alerta K-Beauty: busca ofertas nas lojas autorizadas da Shopee,
// escolhe as melhores, escreve as mensagens e manda para o grupo de RASCUNHOS.
import 'dotenv/config';
import fs from 'node:fs';
import cron from 'node-cron';
import { buscarProdutos, resolverLoja, expandirLink, extrairIds, buscarProdutoPorId, gerarLinkAfiliado, extrairLojaRelampago, buscarRelampagoDaLoja, ehMini, precoDoAnuncio } from './shopee.js';
import { conectar, acharGrupo, enviar, aoReceberMensagem, aoGuardarMensagem, idsDosGrupos, mensagemCitada } from './whatsapp.js';
import { guardar, buscarParecida, totalDoGrupo, lerExportacao, salvarAgora, CHAT_IMPORTADO, buscarPorLink, nomeDoProdutoNoPost, precoPostado } from './memoria.js';
import { precoNaPagina, prepararChrome, motivoChrome } from './navegador.js';
import { referenciaDe, aceitarCom, decidirPreco, trocarPrecosNoTexto, numeroBR, mesmoProduto, palavrasNome } from './precos.js';
import { modoRedator, escolherEEscrever, escreverEscolhidos, temDoisPrecos, testarClaude, configurarPix, completarPix } from './redator.js';
import { relatorioGanhos } from './ganhos.js';
import { interpretar } from './assistente.js';

const FUSO = 'America/Sao_Paulo';
const ARQ_ENVIADOS = 'enviados.json';

const lerConfig = () => JSON.parse(fs.readFileSync('config.json', 'utf8'));
function lerEnviados() {
  try { return JSON.parse(fs.readFileSync(ARQ_ENVIADOS, 'utf8')); } catch { return {}; }
}
function salvarEnviados(e) { fs.writeFileSync(ARQ_ENVIADOS, JSON.stringify(e, null, 2)); }

const reais = (v) => Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

// Mensagem simples, usada só se não houver chave do Claude configurada.
function mensagemSimples(p) {
  completarPix(p);
  const precos = temDoisPrecos(p)
    ? [`💰 *Por: ${reais(p.precoPix)} no Pix*`, `💳 *${reais(p.precoCartao)} no cartão*`]
    : [`💰 *Por: ${reais(p.precoFinal)}* 🔥`];
  return [
    `💜 *${p.productName.trim()}*`,
    '',
    ...precos,
    '✈️ *Impostos calculados no carrinho*',
    '',
    `🛒 *Link:* ${p.offerLink}`,
  ].join('\n');
}

// ---------- Memória do grupo oficial (só leitura) ----------
let idsOficiais = [CHAT_IMPORTADO]; // mensagens importadas do arquivo + grupo oficial ao vivo

/** Marca nos produtos se ela já postou o mesmo produto no grupo oficial (para usar as informações do post). */
function contextoDaMemoria(produtos) {
  let achados = 0;
  for (const p of produtos) {
    if (achados >= 10) break;
    const m = buscarParecida(p.productName, idsOficiais);
    if (m) { p.mensagemAnterior = m.texto.slice(0, 1500); achados++; }
  }
}

// ---------- Histórico de preços (para saber se o preço está bom de verdade) ----------
const ARQ_HIST = 'precos-historico.json';
function lerHist() { try { return JSON.parse(fs.readFileSync(ARQ_HIST, 'utf8')); } catch { return {}; } }
const hojeISO = () => new Date().toLocaleDateString('sv-SE', { timeZone: FUSO }); // 2026-11-30

/** Guarda o menor preço do dia de cada produto e devolve o menor preço dos últimos 60 dias. */
function registrarPreco(hist, itemId, preco) {
  const dia = hojeISO();
  const lista = (hist[itemId] ||= []);
  const hoje = lista.find((x) => x.d === dia);
  if (hoje) hoje.p = Math.min(hoje.p, preco); else lista.push({ d: dia, p: preco });
  const limite = new Date(Date.now() - 60 * 86400000).toLocaleDateString('sv-SE', { timeZone: FUSO });
  hist[itemId] = lista.filter((x) => x.d >= limite);
  const antigos = hist[itemId].filter((x) => x.d !== dia);
  return { menor: antigos.length ? Math.min(...antigos.map((x) => x.p)) : null, dias: antigos.length };
}

/** Chave do produto pelo nome (para não repetir o mesmo produto vindo de outro anúncio). */
const chaveNome = (nome) => 'nome:' + String(nome).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/\[[^\]]*\]/g, ' ').replace(/[^a-z0-9]+/g, ' ').split(' ')
  .filter((w) => w.length > 2 && !/^\d+(ml|g)?$/.test(w)).slice(0, 6).join(' ');

/** Já mandou esse produto? Só manda de novo se baixou pelo menos 3%. */
function bloqueadoPorRepeticao(enviados, chave, preco) {
  const antes = enviados[chave];
  if (!antes) return { bloqueado: false };
  if (typeof antes !== 'object') return { bloqueado: Date.now() - Number(antes) < 30 * 86400000 };
  const pa = Number(antes.preco);
  if (!(pa > 0) || preco > pa * 0.97) return { bloqueado: true };
  return { bloqueado: false, baixouDe: pa };
}

let lojasAutorizadasRodada = new Map();
let falhaDoClaude = null;
let ultimoAvisoFalha = 0;

/** Define o preço do anúncio (sem cair no preço do mini) e guarda a faixa de opções. */
/** Desconto do Pix: só o do config.json (sem chute). */
function prepararPix(config) {
  // O desconto do Pix muda de produto para produto (é um cupom da loja), então não dá para adivinhar:
  // só calcula se ela fixar um valor no config.json.
  const pct = Number(config.descontoPix) > 0 ? Number(config.descontoPix) : 0;
  configurarPix(pct);
  return { pct, origem: pct ? 'config.json' : 'desligado' };
}

function aplicarPreco(p) {
  const { preco, faixa } = precoDoAnuncio(p);
  p.precoFinal = preco;
  p.faixaPreco = faixa;
  return p;
}


/**
 * Manda o rascunho. Antes, abre o produto no Chrome do tablet e usa o preço que aparece lá.
 * Anúncio com várias opções de preço (mini, tamanhos, kits) sem preço claro na página:
 * nas rodadas automáticas é PULADO (melhor não mandar do que mandar preço errado).
 */
async function enviarRascunho(grupoId, produto, mensagem, responderA, { pularIncerto = false } = {}) {
  if (!produto.precoDaPagina && lerConfig().navegador !== false) {
    const tamanho = (String(produto.productName).match(/\d+(?:[.,]\d+)?\s?(?:ml|g)\b/i) || [''])[0];
    const ref = referenciaDe(produto);
    const pg = await precoNaPagina(produto.productLink || produto.offerLink, { tamanho, aceitar: aceitarCom(ref), itemId: produto.itemId }).catch(() => null);
    const d = decidirPreco(produto, pg);
    if (!pg) console.log(`   👀 Não abri a página no Chrome: ${motivoChrome() || 'sem resposta'}`);
    if (d.pix || d.cartao) {
      const novo = trocarPrecosNoTexto(mensagem, d.pix, d.cartao);
      if (novo) {
        mensagem = novo.texto;
        produto.precoDaPagina = true;
        produto.precoFinal = novo.vCartao;
        if (d.faixaPix) produto.faixaPreco = { min: d.faixaPix.min, max: d.faixaPix.max, pix: true, menorDaFaixa: true };
        console.log(`   👀 Preço da página: ${novo.novas.join(' | ')} (${d.motivo})`);
      }
    } else if (pg) console.log(`   🚫 Preço da página não usado: ${d.motivo}`);
  }
  const f = produto.faixaPreco;
  if (f && pularIncerto && (!produto.precoDaPagina || f.menorDaFaixa)) {
    console.log(`   ⏭️  Pulei (várias opções de ${reais(f.min)} a ${reais(f.max)}, sem preço confirmado na página): ${String(produto.productName).slice(0, 50)}`);
    return null;
  }
  const enviada = await enviar(grupoId, mensagem, produto.imageUrl, responderA);
  if (f) {
    const nome = String(produto.productName || '').slice(0, 60);
    const como = f.menorDaFaixa ? `A página só mostrou a faixa, sem a opção escolhida: usei ${reais(produto.precoFinal)} (NÃO confirmado)`
      : produto.precoDaPagina ? `Usei o preço conferido na página (${reais(produto.precoFinal)} no cartão)`
        : `Não consegui conferir na página: usei o menor preço da Shopee (${reais(produto.precoFinal)})`;
    await enviar(grupoId, `⚠️ Confira a opção: o anúncio "${nome}" tem opções de ${reais(f.min)} a ${reais(f.max)}${f.pix ? ' no Pix' : ''} (tamanhos, mini ou kits). `
      + `${como}. Abra o link e veja se é a opção certa.`, null, enviada || undefined).catch(() => {});
  }
  return enviada || true;
}

/** Procura o mesmo produto mais barato nas lojas autorizadas e troca o anúncio, se achar. */
async function trocarPeloMaisBarato(p) {
  const termo = [...palavrasNome(p.productName)].slice(0, 6).join(' ');
  if (!termo) return;
  try {
    const lista = await buscarProdutos({ palavraChave: termo, ordem: 4, limite: 50 });
    const melhor = lista
      .map((x) => aplicarPreco({ ...x }))
      .filter((x) => x.precoFinal > 0 && x.offerLink && !ehMini(x.productName) && !x.faixaPreco
        && lojasAutorizadasRodada.has(String(x.shopId)) && mesmoProduto(p.productName, x.productName))
      .sort((a, b) => a.precoFinal - b.precoFinal)[0];
    if (melhor && melhor.precoFinal < p.precoFinal * 0.99 && String(melhor.itemId) !== String(p.itemId)) {
      console.log(`   🔁 Mais barato em outra loja: ${p.productName.slice(0, 40)} R$ ${p.precoFinal} → R$ ${melhor.precoFinal} (${lojasAutorizadasRodada.get(String(melhor.shopId))})`);
      Object.assign(p, { itemId: melhor.itemId, shopId: melhor.shopId, shopName: melhor.shopName, offerLink: melhor.offerLink, productLink: melhor.productLink,
        imageUrl: melhor.imageUrl || p.imageUrl, precoFinal: melhor.precoFinal, priceDiscountRate: melhor.priceDiscountRate,
        priceMin: melhor.priceMin, priceMax: melhor.priceMax, faixaPreco: null });
    }
  } catch (e) { console.log(`   ⚠️  Comparação entre lojas: ${e.message}`); }
}

/** Busca os candidatos SOMENTE nas lojas autorizadas. */
const normal = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');

async function coletarCandidatos(config, opcoes = {}) {
  const f = config.filtros;
  const enviados = lerEnviados();

  // 1) Descobre o número de cada loja autorizada (ou só da loja que ela pediu)
  const lojasOk = new Map(); // shopId -> nome
  const lojasDaBusca = opcoes.loja
    ? config.lojas.filter((l) => normal(l.nome).includes(normal(opcoes.loja)) || normal(opcoes.loja).includes(normal(l.nome)))
    : config.lojas;
  if (opcoes.loja && !lojasDaBusca.length) throw new Error(`não achei a loja "${opcoes.loja}" na sua lista`);
  for (const loja of lojasDaBusca) {
    try {
      const id = await resolverLoja(loja);
      if (id) lojasOk.set(String(id), loja.nome);
      else console.log(`⚠️  Não achei a loja "${loja.nome}". Coloque no config.json o link de um PRODUTO dela.`);
    } catch (e) { console.log(`⚠️  ${loja.nome}: ${e.message}`); }
  }

  lojasAutorizadasRodada = lojasOk;
  const candidatos = new Map();
  const hist = lerHist();
  const motivos = { repetido: 0, caroVsGrupo: 0, caroVsHistorico: 0 };
  const considerar = (lista) => {
    for (const p of lista) {
      aplicarPreco(p);
      if (!lojasOk.has(String(p.shopId))) continue; // regra: só lojas autorizadas
      if (ehMini(p.productName)) continue; // mini/amostra ela quase nunca posta
      if (!p.offerLink || !p.precoFinal) continue;
      const { menor, dias } = registrarPreco(hist, `v3:${p.itemId}`, p.precoFinal);
      if (p.precoFinal > f.precoMaximo) continue;
      if (Number(p.ratingStar || 5) < f.notaMinima) continue;
      // 1) Não repetir: nem o mesmo anúncio, nem o mesmo produto em outro anúncio (a não ser que tenha baixado)
      const r1 = bloqueadoPorRepeticao(enviados, String(p.itemId), p.precoFinal);
      const r2 = bloqueadoPorRepeticao(enviados, chaveNome(p.productName), p.precoFinal);
      if (r1.bloqueado || r2.bloqueado) { motivos.repetido++; continue; }
      if (r1.baixouDe || r2.baixouDe) p.precoAnteriorEnviado = r1.baixouDe || r2.baixouDe;
      // 2) Comparar com o preço que ela já postou no grupo (últimos 4 meses)
      const postado = precoPostado(p.productName, idsOficiais, 120);
      if (postado && p.precoFinal > postado * 1.1) { motivos.caroVsGrupo++; continue; }
      if (postado) p.precoPostado = postado;
      // 3) Comparar com o menor preço visto nos últimos 60 dias (quando já tem histórico)
      if (menor && dias >= 3 && p.precoFinal > menor * 1.08) { motivos.caroVsHistorico++; continue; }
      if (menor) p.menorPrecoVisto = menor;
      // mesmo produto em vários anúncios: fica com o mais barato
      const ch = chaveNome(p.productName);
      const jaTem = [...candidatos.values()].find((x) => chaveNome(x.productName) === ch);
      if (jaTem && jaTem.precoFinal <= p.precoFinal) continue;
      if (jaTem) candidatos.delete(String(jaTem.itemId));
      candidatos.set(String(p.itemId), p);
    }
  };

  // Pedido de um tipo de produto (ex.: "protetor solar"): busca pelo termo e fica só com as lojas autorizadas
  if (opcoes.termo) {
    for (const ordem of [1, 4]) {
      for (let pagina = 1; pagina <= 3; pagina++) {
        try {
          const lista = await buscarProdutos({ palavraChave: opcoes.termo, ordem, limite: 50, pagina });
          considerar(lista);
          if (lista.length < 50) break;
        } catch (e) { console.log(`⚠️  "${opcoes.termo}": ${e.message}`); break; }
      }
    }
    fs.writeFileSync(ARQ_HIST, JSON.stringify(hist));
    console.log(`   (busca por "${opcoes.termo}" | filtrados: ${motivos.repetido} repetidos, ${motivos.caroVsGrupo} mais caros que no grupo, ${motivos.caroVsHistorico} acima do menor preço recente)`);
    return [...candidatos.values()];
  }

  // 2) Produtos de cada loja (mais vendidos + maior desconto/relevância)
  for (const [shopId, nome] of lojasOk) {
    let total = 0, nomeShopee = '';
    // Várias páginas e ordenações: relevância (1), menor preço (4) e maior comissão (5)
    for (const ordem of [1, 4, 5]) {
      for (let pagina = 1; pagina <= (f.paginasPorLoja || 3); pagina++) {
        try {
          const lista = await buscarProdutos({ shopId, ordem, limite: f.candidatosPorLoja, pagina });
          total += lista.length;
          nomeShopee ||= lista[0]?.shopName || '';
          considerar(lista);
          if (lista.length < f.candidatosPorLoja) break; // acabaram as páginas
        } catch (e) { console.log(`⚠️  ${nome}: ${e.message}`); break; }
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    if (!total) {
      // Plano B: busca pelo nome da loja e fica só com os produtos dessa loja
      try {
        const lista = (await buscarProdutos({ palavraChave: nome, ordem: 1, limite: 50 }))
          .filter((p) => String(p.shopId) === String(shopId));
        total = lista.length;
        nomeShopee ||= lista[0]?.shopName || '';
        considerar(lista);
      } catch (e) { console.log(`⚠️  ${nome} (busca pelo nome): ${e.message}`); }
    }
    console.log(`🏪 ${nome}: ${total} produtos${nomeShopee ? ` (na Shopee: "${nomeShopee}")` : ''}`);
  }
  // 3) Palavras-chave (resultado filtrado para as lojas autorizadas)
  for (const palavra of config.palavrasChave || []) {
    try { considerar(await buscarProdutos({ palavraChave: palavra, ordem: 1, limite: 50 })); }
    catch (e) { console.log(`⚠️  "${palavra}": ${e.message}`); }
  }

  fs.writeFileSync(ARQ_HIST, JSON.stringify(hist));
  console.log(`   (filtrados: ${motivos.repetido} repetidos sem baixar, ${motivos.caroVsGrupo} mais caros que no grupo, ${motivos.caroVsHistorico} acima do menor preço recente)`);
  return [...candidatos.values()];
}

/** Nota de "quão boa é a oferta", calculada com dados reais (não só o desconto do anúncio). */
function notaDaOferta(p) {
  let n = 0;
  if (p.precoPostado) n += (1 - p.precoFinal / p.precoPostado) * 100;          // mais barato que ela já postou
  if (p.menorPrecoVisto && p.precoFinal <= p.menorPrecoVisto * 1.01) n += 15;  // no menor preço recente
  if (p.precoAnteriorEnviado) n += 20;                                          // baixou desde o último envio
  n += Math.min(Number(p.priceDiscountRate || 0), 60) * 0.3;
  n += Math.log10(Number(p.sales || 0) + 1) * 3;
  if (Number(p.ratingStar || 0) >= 4.8) n += 3;
  return n;
}

/** Escolhe e escreve. Devolve [{ produto, mensagem }]. */
async function prepararMensagens(config, opcoes = {}) {
  const todos = await coletarCandidatos(config, opcoes);
  console.log(`🔎 ${todos.length} produtos candidatos nas lojas autorizadas.`);
  if (!todos.length) return [];
  // Manda para o Claude só as melhores pela nota (lista enxuta = melhor escolha e menos limite gasto)
  const candidatos = todos.sort((a, b) => notaDaOferta(b) - notaDaOferta(a)).slice(0, config.filtros.candidatosParaClaude || 40);
  const max = Math.min(Number(opcoes.maximo) || config.filtros.maximoPorRodada, 20);

  const modo = modoRedator(config);
  if (modo !== 'simples') {
    try {
      contextoDaMemoria(candidatos);
      // Antes de escrever: para cada produto, procura o MESMO produto mais barato nas outras lojas autorizadas
      for (const p of candidatos.slice(0, 15)) await trocarPeloMaisBarato(p);
      const escolhidos = await escolherEEscrever(candidatos, { maximo: max, modelo: config.modeloClaude, modo });
      escolhidos.forEach((e) => console.log(`   ✔ ${e.produto.productName.slice(0, 60)}: ${e.motivo}`));
      return escolhidos;
    } catch (e) {
      // Sem o Claude não dá para julgar se a oferta é boa: não manda ofertas, mas AVISA o motivo
      console.log(`⚠️  O Claude não conseguiu escolher agora (${e.message}). Nenhuma oferta nesta rodada.`);
      falhaDoClaude = e.message;
      return [];
    }
  }
  // Versão simples: pega os de maior desconto, só com nome, preço e link
  return candidatos
    .sort((a, b) => Number(b.priceDiscountRate || 0) - Number(a.priceDiscountRate || 0))
    .slice(0, max)
    .map((p) => ({ produto: p, mensagem: mensagemSimples(p) }));
}

let rodadaEmAndamento = false;

/** Rodada de ofertas. opcoes: { manual, maximo, loja, termo, msg } (manual = pedida por ela no grupo). */
async function rodada(opcoes = {}) {
  const config = lerConfig();
  const grupoId = await acharGrupo(config.grupoRascunhos, config.gruposProibidos);
  if (!grupoId) return;
  if (rodadaEmAndamento) {
    if (opcoes.manual) await enviar(grupoId, '⏳ Já estou buscando ofertas agora, espera essa terminar.', null, opcoes.msg).catch(() => {});
    return;
  }
  rodadaEmAndamento = true;
  try { await rodadaInterna(config, grupoId, opcoes); } finally { rodadaEmAndamento = false; }
}

const finalizarSemItens = () => console.log('Nenhuma oferta nesta rodada (login do Claude expirado).');

async function rodadaInterna(config, grupoId, opcoes) {
  prepararPix(config);
  console.log(`\n⏰ ${new Date().toLocaleString('pt-BR', { timeZone: FUSO })}: buscando ofertas${opcoes.manual ? ' (pedido no grupo)' : ''}...`);
  falhaDoClaude = null;
  let itens;
  try { itens = await prepararMensagens(config, opcoes); }
  catch (e) {
    if (opcoes.manual) await enviar(grupoId, `⚠️ Não consegui buscar: ${e.message}.`, null, opcoes.msg).catch(() => {});
    return;
  }
  if (opcoes.manual && falhaDoClaude) ultimoAvisoFalha = 0; // no pedido manual, sempre explica a falha
  if (falhaDoClaude && Date.now() - ultimoAvisoFalha > 6 * 3600000) {
    ultimoAvisoFalha = Date.now();
    // Só diz "limite" quando o erro fala isso com todas as letras; senão mostra o motivo real
    const limite = /usage limit|limit reached|hit your limit|rate[ _-]?limit|too many requests|\b429\b|limite de uso/i.test(falhaDoClaude);
    const login = /authenticate|auth login|setup-token|oauth|\/login|not logged in|invalid api key/i.test(falhaDoClaude);
    if (login) {
      await enviar(grupoId, '⚠️ Rodada sem ofertas: o *login do Claude no tablet expirou*. É preciso gerar um token novo (claude setup-token) e colocar no .env do robô. Veja o guia, parte "Login do Claude".').catch(() => {});
      return finalizarSemItens();
    }
    await enviar(grupoId, limite
      ? `⚠️ Rodada sem ofertas: o limite de uso do seu Claude acabou por agora.\n\nMotivo: ${falhaDoClaude.slice(0, 200)}`
      : `⚠️ Rodada sem ofertas: o Claude do tablet deu erro.\n\nMotivo: ${falhaDoClaude.slice(0, 300)}\n\nEscreva *teste claude* aqui para testar.`).catch(() => {});
  }
  if (!itens.length) {
    console.log('Nenhuma oferta boa nesta rodada.');
    if (opcoes.manual && !falhaDoClaude) await enviar(grupoId, '🤷‍♀️ Não achei nenhuma oferta boa e nova agora (as que já mandei só voltam se o preço baixar).', null, opcoes.msg).catch(() => {});
    return;
  }

  const enviados = lerEnviados();
  let feitos = 0, pulados = 0;
  for (const { produto, mensagem } of itens) {
    if (!(await enviarRascunho(grupoId, produto, mensagem, undefined, { pularIncerto: true }))) { pulados++; continue; }
    feitos++;
    enviados[produto.itemId] = { ts: Date.now(), preco: produto.precoFinal };
    enviados[chaveNome(produto.productName)] = { ts: Date.now(), preco: produto.precoFinal };
    salvarEnviados(enviados);
    await new Promise((r) => setTimeout(r, 4000 + Math.random() * 4000));
  }
  console.log(`✅ ${feitos} rascunhos enviados para "${config.grupoRascunhos}"${pulados ? ` (${pulados} pulados: preço não confirmado na página)` : ''}.`);
  if (opcoes.manual && pulados) {
    await enviar(grupoId, `ℹ️ ${feitos} rascunho(s) feitos. Pulei ${pulados} oferta(s) com várias opções (tamanhos/kits) porque não consegui confirmar o preço certo na página.`, null, opcoes.msg).catch(() => {});
  }
}

/** Modo manual: produto que o Claude não escreveu (ou que a trava descartou) ganha a versão simples. */
function completarLote(lote, itens, relampago = false) {
  const feitos = new Set(itens.map((i) => i.produto));
  const faltam = lote.filter((p) => !feitos.has(p));
  if (faltam.length) console.log(`   ✏️  ${faltam.length} produto(s) sem texto do Claude: vão na versão simples.`);
  return [...itens, ...faltam.map((p) => ({ produto: p, mensagem: (relampago ? '⚡ *Oferta relâmpago*\n\n' : '') + mensagemSimples(p) }))];
}

// ---------- Modo manual: ela cola links da Shopee no grupo de rascunhos ----------
const REGEX_LINK = /https?:\/\/[^\s]*(?:shopee\.com\.br|shope\.ee|shp\.ee)[^\s]*/gi;
let lojasAutorizadas = null; // shopId -> nome

async function carregarLojasAutorizadas(config) {
  if (lojasAutorizadas) return lojasAutorizadas;
  lojasAutorizadas = new Map();
  for (const loja of config.lojas) {
    try { const id = await resolverLoja(loja); if (id) lojasAutorizadas.set(String(id), loja.nome); } catch {}
  }
  return lojasAutorizadas;
}

let geracao = 0; // muda quando ela manda "parar": os envios em andamento são cancelados
const cancelado = (g) => g !== geracao;

/** Pedaço do texto da página em volta de uma palavra (para diagnóstico). */
const trechoPerto = (texto, re) => { const i = String(texto).search(re); return i < 0 ? '' : String(texto).slice(Math.max(0, i - 150), i + 250); };



/** Passo a passo do preço de um produto, igual à rodada (sem Claude). Devolve o texto do relatório. */
async function diagnosticarPreco(link) {
  const L = ['🔎 *Diagnóstico de preço*', ''];
  const rs = (v) => (v > 0 ? reais(v) : '—');
  // 1) Qual é o produto
  let completo = link;
  try { completo = await expandirLink(link); } catch {}
  let ids = extrairIds(completo);
  let pgAntes = null;
  if (!ids) {
    pgAntes = await precoNaPagina(link).catch(() => null);
    if (pgAntes?.urlFinal) ids = extrairIds(pgAntes.urlFinal);
  }
  if (!ids) return [...L, '❌ Não consegui descobrir qual é o produto desse link (nem abrindo no Chrome).', pgAntes ? '' : `Chrome: ${motivoChrome() || 'não abriu'}`].join('\n');
  // 2) Dados da Shopee (API)
  let p = null;
  try { p = await buscarProdutoPorId(ids); } catch (e) { L.push(`❌ API da Shopee: ${e.message}`); }
  if (!p) return [...L, '❌ Produto não encontrado no programa de afiliados.'].join('\n');
  aplicarPreco(p);
  p.precoPostado = precoPostado(p.productName, idsOficiais, 120) || 0;
  L.push(`📦 ${p.productName}`);
  L.push(`1️⃣ API: menor ${rs(Number(p.priceMin))} | maior ${rs(Number(p.priceMax))}${p.faixaPreco ? ' → *várias opções*' : ' → preço único'}`);
  L.push(`2️⃣ Mini/amostra pelo nome: ${ehMini(p.productName) ? 'SIM (ficaria fora das rodadas)' : 'não'}`);
  L.push(`3️⃣ Preço que você já postou (4 meses): ${rs(p.precoPostado)}`);
  const ref = referenciaDe(p);
  L.push(`4️⃣ Referência para conferir o Pix: ${ref ? `${rs(ref.valor)} (${ref.origem}); Pix aceito entre ${rs(ref.valor * ref.min)} e ${rs(ref.valor * ref.max)}` : 'nenhuma (várias opções e nunca postado)'}`);
  // 3) Página no Chrome
  const tamanho = (String(p.productName).match(/\d+(?:[.,]\d+)?\s?(?:ml|g)\b/i) || [''])[0];
  const pg = await precoNaPagina(p.productLink || p.offerLink, { tamanho, aceitar: aceitarCom(ref), itemId: p.itemId }).catch(() => null);
  if (!pg) L.push(`5️⃣ Chrome: ❌ ${motivoChrome() || 'não abriu'}`);
  else {
    const vistos = (pg.vistos || []).map((v) => v.pix ? `Pix ${rs(v.pix)}${v.cartao ? ` / cartão ${rs(v.cartao)}` : ''}`
      : v.faixaPix ? `faixa Pix ${rs(v.faixaPix.min)} a ${rs(v.faixaPix.max)}` : '').filter(Boolean);
    L.push(`5️⃣ Chrome viu: ${[...new Set(vistos)].join(' | ') || (pg.cartao ? `só cartão ${rs(pg.cartao)}` : 'nenhum preço')}`);
  }
  // 4) Decisão
  const d = decidirPreco(p, pg);
  L.push('', d.pix || d.cartao ? `✅ *Usaria: Pix ${rs(d.pix)} | cartão ${rs(d.cartao || p.precoFinal)}*` : `⚠️ *Não usaria preço da página* → rascunho com ${rs(p.precoFinal)}`);
  L.push(`Motivo: ${d.motivo}`);
  if (p.faixaPreco && (!(d.pix || d.cartao) || d.faixaPix)) L.push('Na rodada automática esse produto seria *pulado* (várias opções sem preço confirmado).');
  return L.join('\n');
}

/** Ela responde um rascunho com "pix 89,14" (e opcional "cartão 100,90"): o robô refaz com o preço certo. */
async function corrigirPrecoDoRascunho(grupoId, texto, msg) {
  const pix = texto.match(/pix\D{0,6}(\d{1,4}(?:\.\d{3})*(?:,\d{1,2})?)/i);
  const cartao = texto.match(/cart[aã]o\D{0,6}(\d{1,4}(?:\.\d{3})*(?:,\d{1,2})?)/i);
  if (!pix && !cartao) return false;
  if (texto.trim().length > 60) return false;
  const citada = await mensagemCitada(msg);
  if (!citada?.texto || !/💰/.test(citada.texto)) return false;
  const novo = trocarPrecosNoTexto(citada.texto, pix ? numeroBR(pix[1]) : 0, cartao ? numeroBR(cartao[1]) : 0);
  if (!novo) return false;
  const { texto: textoNovo, novas } = novo;
  console.log(`\n✏️  Preço corrigido no rascunho: ${novas.join(' | ')}`);
  await enviar(grupoId, textoNovo, citada.imagem || null, msg);
  return true;
}

async function tratarLinks(grupoId, texto, msg) {
  prepararPix(lerConfig());
  if (await corrigirPrecoDoRascunho(grupoId, texto, msg).catch((e) => { console.log(`   ⚠️  Correção de preço: ${e.message}`); return false; })) return;
  if (/^\s*(parar|pare|stop)\s*[.!]*\s*$/i.test(texto)) {
    geracao++;
    console.log('⏹️  Envios interrompidos a pedido.');
    await enviar(grupoId, '⏹️ Parei os envios.', null, msg);
    return;
  }
  // "ganhos" (ontem) ou "ganhos hoje": relatório de comissões
  // "teste claude": testa o Claude Code do tablet e mostra o resultado ou o erro exato
  if (/^\W*teste?\s+(o\s+)?claude\W*$/i.test(texto.trim())) {
    console.log('\n🧪 Testando o Claude...');
    const r = await testarClaude(lerConfig().modeloClaude);
    console.log(`   ${r}`);
    await enviar(grupoId, r, null, msg).catch(() => {});
    return;
  }
  // "diagnostico <link>": mostra passo a passo de onde sai o preço de um produto (sem Claude)
  if (/^\W*diagn[oó]stico\b/i.test(texto.trim())) {
    const link = (texto.match(REGEX_LINK) || [])[0];
    REGEX_LINK.lastIndex = 0;
    if (!link) { await enviar(grupoId, 'Mande junto o link do produto, assim: *diagnostico* https://shopee.com.br/...', null, msg).catch(() => {}); return; }
    console.log(`\n🔎 Diagnóstico de ${link}...`);
    let rel;
    try { rel = await diagnosticarPreco(link); } catch (e) { rel = `❌ Diagnóstico parou: ${e.message}`; }
    await enviar(grupoId, rel, null, msg).catch(() => {});
    return;
  }
  // "teste navegador [link]": abre um produto no Chrome do tablet e mostra o preço que leu
  if (/^\W*teste?\s+(o\s+)?(navegador|chrome)\b/i.test(texto.trim())) {
    const link = (texto.match(REGEX_LINK) || [])[0];
    REGEX_LINK.lastIndex = 0;
    if (!link) { await enviar(grupoId, 'Mande junto o link de um produto, assim: *teste navegador* https://shopee.com.br/...', null, msg).catch(() => {}); return; }
    console.log(`\n🧪 Testando o Chrome com ${link}...`);
    const ok = await prepararChrome();
    if (!ok) { await enviar(grupoId, `❌ Não consegui usar o Chrome do tablet: ${motivoChrome()}.`, null, msg).catch(() => {}); return; }
    const pg = await precoNaPagina(link);
    const resp = !pg ? `❌ Abri o Chrome, mas a página não respondeu: ${motivoChrome()}.`
      : pg.pix || pg.cartao ? `✅ Chrome funcionando! Li na página: Pix ${pg.pix ? reais(pg.pix) : '—'} | cartão ${pg.cartao ? reais(pg.cartao) : '—'}${pg.faixa ? ' (com várias opções)' : ''}`
        + (pg.pix && !pg.cartao ? `\n\nTrecho da página perto do preço:\n${trechoPerto(pg.texto, /no\s+Pix/i)}` : '')
      : `⚠️ Abri a página, mas não achei o preço do Pix. Começo do que apareceu:\n\n${pg.texto.slice(0, 400)}`;
    console.log(`   ${resp.split('\n')[0]}`);
    await enviar(grupoId, resp, null, msg).catch(() => {});
    return;
  }
  // Aceita variações: "Ganhos", "ganhos de ontem", "ganhos hoje 🙏", "comissões", "relatório"...
  const curto = texto.trim().length <= 40 && !REGEX_LINK.test(texto);
  REGEX_LINK.lastIndex = 0;
  if (curto && /^\W*(ganhos?|ganhei|comiss(?:[aã]o|[oõ]es)|relat[oó]rio|convers(?:[aã]o|[oõ]es))\b/i.test(texto.normalize('NFC'))) {
    const qual = /hoje/i.test(texto) ? 'hoje' : 'ontem';
    console.log(`\n💰 Pedido de ganhos (${qual}) recebido. Buscando as conversões na Shopee...`);
    try { await enviar(grupoId, await relatorioGanhos(qual), null, msg); console.log('   ✅ Relatório de ganhos enviado.'); }
    catch (e) {
      console.log(`   ⚠️  Ganhos: ${e.message}`);
      await enviar(grupoId, `⚠️ Não consegui buscar os ganhos agora (${e.message}). Tente de novo daqui a 1 minuto.`, null, msg).catch(() => {});
    }
    return;
  }
  // "ofertas" / "rodada" / "buscar ofertas": rodada na hora (sem gastar o assistente)
  if (/^\W*(ofertas?|rodada|buscar ofertas|puxar ofertas|promo[cç](?:[aã]o|[oõ]es))\W*$/i.test(texto.trim())) {
    await enviar(grupoId, '🔎 Buscando ofertas agora... (leva uns minutos)', null, msg).catch(() => {});
    await rodada({ manual: true, msg });
    return;
  }
  const minhaGeracao = geracao;
  let links = [...new Set(texto.match(REGEX_LINK) || [])];
  REGEX_LINK.lastIndex = 0;
  // Sem link (e com pedido "adicionar loja" o link vai para o assistente): o assistente interpreta
  if (!links.length || /(adiciona|coloca|inclui|remove|tira)\w*\s+(essa |esta |a |uma )?loja|nova loja/i.test(texto)) return atenderPedido(grupoId, texto, msg);
  const limite = Number(lerConfig().relampagoMaximo || 15);
  if (links.length > limite) {
    await enviar(grupoId, `Recebi ${links.length} links. Vou fazer só os ${limite} primeiros (para parar, escreva *parar*).`, null, msg);
    links = links.slice(0, limite);
  }
  const config = lerConfig();
  const relampago = /rel[aâ]mpago|flash/i.test(texto);
  const numero = (t) => Number(String(t).replace(/\./g, '').replace(',', '.'));
  const precosDaPagina = {};
  // Preços que o atalho leu na tela, por NOME do produto: "* Nome do produto | pix=97,32"
  const precosPorNome = [];
  for (const linha of texto.split('\n')) {
    const m = linha.match(/^\*\s*(.+?)\s*\|(.*)$/);
    if (!m) continue;
    const pix = m[2].match(/pix=([\d.,]+)/i);
    const cartao = m[2].match(/cartao=([\d.,]+)/i);
    precosPorNome.push({ nome: m[1], pix: pix && numero(pix[1]), cartao: cartao && numero(cartao[1]), esgotado: /esgotado/i.test(m[2]) });
  }
  const palavras = (t) => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  const precoPeloNome = (nomeProduto) => {
    const alvo = new Set(palavras(nomeProduto));
    let melhor = null, nota = 0;
    for (const c of precosPorNome) {
      const ws = palavras(c.nome);
      if (!ws.length) continue;
      const n = ws.filter((w) => alvo.has(w)).length / ws.length;
      if (n > nota) { nota = n; melhor = c; }
    }
    return nota >= 0.6 ? melhor : null;
  };
  for (const linha of texto.split('\n')) {
    const ids = extrairIds(linha);
    if (!ids) continue;
    const pix = linha.match(/pix=([\d.,]+)/i);
    const cartao = linha.match(/cartao=([\d.,]+)/i);
    if (pix || cartao) precosDaPagina[ids.itemId] = { pix: pix && numero(pix[1]), cartao: cartao && numero(cartao[1]) };
  }
  const lojas = await carregarLojasAutorizadas(config);
  console.log(`\n🔗 Recebi ${links.length} link(s) no grupo${relampago ? ' (relâmpago)' : ''}.`);

  const produtos = [];
  for (const link of links) {
    if (cancelado(minhaGeracao)) return;
    const completo = await expandirLink(link);
    let ids = extrairIds(completo);

    // Plano B: link curto de um post antigo dela → acha o produto pelo nome escrito no post
    if (!ids && /s\.shopee\.com\.br|shope\.ee|shp\.ee/i.test(link)) {
      const post = buscarPorLink(link, idsOficiais);
      const nome = post && nomeDoProdutoNoPost(post.texto);
      if (nome) {
        console.log(`   📚 Link de um post antigo: "${nome}". Procurando nas lojas autorizadas...`);
        const lista = await buscarProdutos({ palavraChave: nome, ordem: 1, limite: 30 }).catch(() => []);
        const palavras = nome.toLowerCase().split(/[^a-z0-9à-ú]+/i).filter((w) => w.length > 2);
        const nota = (p) => palavras.filter((w) => p.productName.toLowerCase().includes(w)).length;
        const melhor = lista
          .sort((a, b) => nota(b) - nota(a))[0];
        if (melhor && nota(melhor) >= Math.min(2, palavras.length)) ids = { shopId: String(melhor.shopId), itemId: String(melhor.itemId) };
        else console.log('   ⚠️  Não achei esse produto na Shopee pelo nome.');
      }
    }

    // Link da aba "ofertas relâmpago" de uma loja: tenta ler cada produto da lista
    const lojaRelampago = extrairLojaRelampago(completo);
    if (lojaRelampago) {
      const ok = await tratarListaRelampago(grupoId, lojaRelampago, completo, lojas, config, msg);
      if (ok) continue; // se não deu para ler a lista, cai no link de afiliada da lista (abaixo)
    }

    if (!ids && /s\.shopee\.com\.br|shope\.ee|shp\.ee/i.test(completo)) {
      // Link curto que não deu para abrir (a Shopee só resolve dentro do navegador)
      await enviar(grupoId, [
        '⚠️ Não consegui descobrir qual é o produto desse link curto (s.shopee.com.br).',
        '',
        'Para eu fazer o rascunho, mande o *link completo*: abra o produto no Chrome e copie o endereço da barra',
        '(começa com shopee.com.br/ e tem o nome do produto).',
      ].join('\n'), null, msg);
      continue;
    }

    if (!ids) {
      // Link de lista (ofertas relâmpago da loja, página da loja, cupom...): vira link de afiliada
      try {
        const curto = await gerarLinkAfiliado(completo);
        const ehRelampago = relampago || /flash/i.test(completo);
        const linhas = ehRelampago
          ? ['⚡ *Ofertas relâmpago no ar!*', '', 'Preços especiais por tempo limitado. Corre antes que acabe! ⏳', '', '👇 Veja todas aqui:', curto]
          : ['🛍️ *Ofertas selecionadas*', '', '👇 Confira aqui:', curto];
        linhas.push('', '✈️ *Impostos calculados no carrinho*');
        await enviar(grupoId, linhas.join('\n'), null, msg);
      } catch (e) {
        await enviar(grupoId, `⚠️ Não consegui gerar o link de afiliada para este link (${e.message}).`, null, msg);
      }
      continue;
    }

    const p = await buscarProdutoPorId(ids).catch(() => null);
    if (!p?.offerLink) {
      await enviar(grupoId, '⚠️ Não encontrei esse produto no programa de afiliados da Shopee.', null, msg);
      continue;
    }
    aplicarPreco(p);
    const pg = precosDaPagina[String(p.itemId)] || precoPeloNome(p.productName);
    if (pg?.esgotado) { console.log(`   ⏭️  Esgotado, pulei: ${p.productName.slice(0, 50)}`); continue; }
    if (pg) {
      // O preço que aparece na página é o que a cliente vai ver: ele manda
      if (pg.cartao > 0) p.precoFinal = pg.cartao;
      if (pg.cartao > 0 || pg.pix > 0) p.precoDaPagina = true;
      p.precoPix = pg.pix || 0;
      p.precoCartao = pg.cartao || 0;
      // Só achou o preço do Pix na página: o preço normal (cartão) é o da API
      if (pg.pix > 0 && !(pg.cartao > 0)) p.precoCartao = p.precoFinal;
    }
    produtos.push(p);
  }
  if (!produtos.length) return;

  if (cancelado(minhaGeracao)) return;
  if (produtos.length > 3) {
    await enviar(grupoId, `${relampago ? '⚡ ' : ''}Recebi ${produtos.length} produtos. Preparando os rascunhos... (para parar, escreva *parar*)`, null, msg);
  }
  const modo = modoRedator(config);
  let total = 0;
  // Escreve em grupos de 5, para não ficar pesado
  for (let i = 0; i < produtos.length; i += 5) {
    const lote = produtos.slice(i, i + 5);
    let itens;
    try {
      if (modo === 'simples') throw new Error('modo simples');
      contextoDaMemoria(lote);
      itens = completarLote(lote, await escreverEscolhidos(lote, { modelo: config.modeloClaude, modo, relampago }), relampago);
    } catch (e) {
      console.log(`⚠️  O Claude não conseguiu escrever agora (${e.message}). Mandando a versão simples.`);
      itens = lote.map((p) => ({ produto: p, mensagem: (relampago ? '⚡ *Oferta relâmpago*\n\n' : '') + mensagemSimples(p) }));
    }
    for (const { produto, mensagem } of itens) {
      if (cancelado(minhaGeracao)) return;
      await enviarRascunho(grupoId, produto, mensagem, produtos.length <= 3 ? msg : undefined);
      total++;
      await new Promise((r) => setTimeout(r, 3000 + Math.random() * 3000));
    }
  }
  console.log(`✅ ${total} rascunho(s) feitos a partir dos links.`);
}

/**
 * Lê a lista de ofertas relâmpago da loja e manda um rascunho para cada produto.
 * Devolve false se não conseguiu ler a lista (aí o robô manda só o link da lista).
 */
async function tratarListaRelampago(grupoId, shopId, link, lojas, config, msg) {
  const minhaGeracao = geracao;
  let lista;
  try {
    lista = await buscarRelampagoDaLoja(shopId);
  } catch (e) {
    console.log(`⚠️  Relâmpago: ${e.message}`);
    await enviar(grupoId, `⚠️ Não consegui abrir a lista de ofertas relâmpago (${e.message}). Vou mandar o link da lista:`, null, msg);
    return false;
  }
  if (!lista.itens.length) {
    await enviar(grupoId, '⚡ Essa loja não tem ofertas relâmpago acontecendo agora.', null, msg);
    return true;
  }
  const max = Number(config.relampagoMaximo || 15);
  const nomeLoja = lojas.get(String(shopId)) || 'loja';
  const hora = (t) => new Date(t * 1000).toLocaleTimeString('pt-BR', { timeZone: FUSO, hour: '2-digit', minute: '2-digit' });
  const agora = Date.now() / 1000;
  const quando = lista.sessao?.inicio > agora ? ` (começa às ${hora(lista.sessao.inicio)})`
    : lista.sessao?.fim ? ` (até ${hora(lista.sessao.fim)})` : '';
  await enviar(grupoId, `⚡ Achei ${lista.itens.length} ofertas relâmpago da ${nomeLoja}${quando}. Preparando os rascunhos de até ${max}...`, null, msg);

  const produtos = [];
  for (const it of lista.itens.slice(0, max)) {
    const p = await buscarProdutoPorId(it).catch(() => null);
    if (!p?.offerLink) continue;
    const precoApi = aplicarPreco(p).precoFinal;
    // Usa o preço relâmpago só se fizer sentido (menor ou igual ao preço normal)
    p.precoFinal = it.precoRelampago && (!precoApi || it.precoRelampago <= precoApi) ? it.precoRelampago : precoApi;
    if (p.precoFinal !== precoApi) p.faixaPreco = null; // preço relâmpago do próprio item
    produtos.push(p);
  }
  if (!produtos.length) {
    await enviar(grupoId, '⚠️ Achei a lista, mas nenhum produto dela está no programa de afiliados.', null, msg);
    return true;
  }

  const modo = modoRedator(config);
  // Escreve em grupos de 5, para não ficar pesado
  for (let i = 0; i < produtos.length; i += 5) {
    const lote = produtos.slice(i, i + 5);
    let itens;
    try {
      if (modo === 'simples') throw new Error('modo simples');
      contextoDaMemoria(lote);
      itens = completarLote(lote, await escreverEscolhidos(lote, { modelo: config.modeloClaude, modo, relampago: true }), true);
    } catch (e) {
      console.log(`⚠️  O Claude não conseguiu escrever agora (${e.message}). Mandando a versão simples.`);
      itens = lote.map((p) => ({ produto: p, mensagem: '⚡ *Oferta relâmpago*\n\n' + mensagemSimples(p) }));
    }
    for (const { produto, mensagem } of itens) {
      if (cancelado(minhaGeracao)) return true;
      await enviarRascunho(grupoId, produto, mensagem);
      await new Promise((r) => setTimeout(r, 3000 + Math.random() * 3000));
    }
  }
  console.log(`✅ ${produtos.length} rascunhos de ofertas relâmpago enviados.`);
  return true;
}

// ---------- Agendamento das rodadas (pode ser refeito quando ela muda os horários) ----------
let tarefasRodada = [];
function agendarRodadas() {
  tarefasRodada.forEach((t) => t.stop());
  tarefasRodada = lerConfig().horarios.map((h) => {
    const [hora, min] = h.split(':').map(Number);
    return cron.schedule(`${min} ${hora} * * *`, () => rodada().catch((e) => console.log('Erro:', e.message)), { timezone: FUSO });
  });
}

// ---------- Assistente: ela escreve do jeito dela e o robô executa ----------
const salvarConfig = (c) => fs.writeFileSync('config.json', JSON.stringify(c, null, 2) + '\n');
const IGNORAR = /^\W*(ok+|blz|beleza|show|top|kk+|rs+|haha+|obrigad[ao]|valeu|vlw|sim|n[aã]o|t[aá]|certo|perfeito|amei|👍|❤️|🙏|😍)\W*$/i;

/** Procura um produto específico e manda o rascunho do anúncio mais barato. */
async function buscarProdutoEspecifico(grupoId, termo, todasAsLojas, msg) {
  const config = lerConfig();
  const lojas = await carregarLojasAutorizadas(config);
  const palavras = String(termo).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  let lista = [];
  for (const ordem of [1, 4]) lista.push(...(await buscarProdutos({ palavraChave: termo, ordem, limite: 50 }).catch(() => [])));
  const nota = (p) => palavras.filter((w) => p.productName.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().includes(w)).length / (palavras.length || 1);
  lista = lista
    .map((p) => aplicarPreco({ ...p }))
    .filter((p) => p.precoFinal > 0 && p.offerLink && (ehMini(termo) || !ehMini(p.productName)) && (todasAsLojas || lojas.has(String(p.shopId))) && nota(p) >= 0.75)
    .sort((a, b) => a.precoFinal - b.precoFinal);
  if (!lista.length) {
    await enviar(grupoId, `🤷‍♀️ Não achei "${termo}"${todasAsLojas ? '' : ' nas suas lojas autorizadas'}. Se quiser, me peça para procurar em qualquer loja.`, null, msg);
    return;
  }
  const p = lista[0];
  contextoDaMemoria([p]);
  let itens;
  try { itens = await escreverEscolhidos([p], { modelo: config.modeloClaude, modo: modoRedator(config) }); }
  catch { itens = [{ produto: p, mensagem: mensagemSimples(p) }]; }
  for (const { produto, mensagem } of itens) await enviarRascunho(grupoId, produto, mensagem, msg);
}

async function atenderPedido(grupoId, texto, msg) {
  if (texto.trim().length < 3 || IGNORAR.test(texto.trim())) return;
  const config = lerConfig();
  console.log(`\n🤖 Interpretando: "${texto.slice(0, 60)}"`);
  let r;
  try { r = await interpretar(texto, config); }
  catch (e) {
    console.log(`   ⚠️  Assistente: ${e.message}`);
    await enviar(grupoId, `⚠️ Não consegui entender agora (o Claude do tablet deu erro: ${e.message.slice(0, 150)}).`, null, msg).catch(() => {});
    return;
  }
  console.log(`   → ação: ${r.acao}`);
  const responder = (t) => enviar(grupoId, t, null, msg).catch(() => {});
  switch (r.acao) {
    case 'buscar_ofertas':
      await responder(r.resposta || '🔎 Buscando ofertas...');
      await rodada({ manual: true, maximo: r.maximo, loja: r.loja, termo: r.termo, msg });
      break;
    case 'buscar_produto':
      if (!r.termo) return responder(r.resposta || 'Qual produto você quer que eu procure?');
      await responder(r.resposta || `🔎 Procurando ${r.termo}...`);
      await buscarProdutoEspecifico(grupoId, r.termo, !!r.todasAsLojas, msg);
      break;
    case 'ganhos':
      try { await responder(await relatorioGanhos(r.qual || 'ontem')); }
      catch (e) { await responder(`⚠️ Não consegui buscar os ganhos agora (${e.message}).`); }
      break;
    case 'mudar_horarios': {
      const hs = (r.horarios || []).map((h) => String(h).trim()).filter((h) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(h))
        .map((h) => h.padStart(5, '0'));
      if (!hs.length || hs.length > 12) return responder('Me diga os horários assim: 9h, 15h e 21h.');
      config.horarios = [...new Set(hs)].sort();
      salvarConfig(config);
      agendarRodadas();
      await responder(`✅ Pronto! Rodadas automáticas às ${config.horarios.join(', ')}.`);
      break;
    }
    case 'mudar_maximo': {
      const n = Number(r.maximo);
      if (!(n >= 1 && n <= 20)) return responder('Me diga um número de 1 a 20.');
      config.filtros.maximoPorRodada = n;
      salvarConfig(config);
      await responder(`✅ Pronto! Agora são até ${n} ofertas por rodada.`);
      break;
    }
    case 'adicionar_loja': {
      const link = r.link || (texto.match(REGEX_LINK) || [])[0];
      REGEX_LINK.lastIndex = 0;
      if (!link) return responder('Me mande o link de um produto dessa loja (o link completo, do Chrome) que eu adiciono.');
      const nome = r.loja || 'Loja nova';
      const id = await resolverLoja({ nome, link }).catch(() => null);
      if (!id) return responder('Não consegui identificar a loja por esse link. Mande o link completo de um produto dela.');
      if (config.lojas.some((l) => normal(l.nome) === normal(nome))) return responder(`A loja ${nome} já está na lista.`);
      config.lojas.push({ nome, link });
      salvarConfig(config);
      lojasAutorizadas = null;
      await responder(`✅ Loja ${nome} adicionada! Ela entra nas próximas rodadas.`);
      break;
    }
    case 'remover_loja': {
      const antes = config.lojas.length;
      config.lojas = config.lojas.filter((l) => !(r.loja && normal(l.nome).includes(normal(r.loja))));
      if (config.lojas.length === antes) return responder(`Não achei a loja "${r.loja || ''}" na lista.`);
      salvarConfig(config);
      lojasAutorizadas = null;
      await responder(`✅ Loja removida. Lojas agora: ${config.lojas.map((l) => l.nome).join(', ')}.`);
      break;
    }
    case 'ver_config':
      await responder([
        '⚙️ *Como o robô está configurado*', '',
        `⏰ Rodadas automáticas: ${config.horarios.join(', ')}`,
        `🔢 Até ${config.filtros.maximoPorRodada} ofertas por rodada`,
        `🏪 Lojas: ${config.lojas.map((l) => l.nome).join(', ')}`,
        `🤖 Modelo: ${config.modeloClaude}`,
      ].join('\n'));
      break;
    case 'parar':
      geracao++;
      await responder('⏹️ Parei os envios.');
      break;
    default:
      await responder(r.resposta || 'Não entendi, pode repetir?');
  }
}

// Véspera de data dupla da Shopee (3/3, 4/4 ... 11/11, 12/12)
async function avisoDataDupla() {
  const amanha = new Date(new Date().toLocaleString('en-US', { timeZone: FUSO }));
  amanha.setDate(amanha.getDate() + 1);
  const d = amanha.getDate(), m = amanha.getMonth() + 1;
  if (d !== m) return;
  const config = lerConfig();
  const grupoId = await acharGrupo(config.grupoRascunhos, config.gruposProibidos);
  if (!grupoId) return;
  const texto = [
    `🚨 *Amanhã é ${d}/${m} na Shopee, meninas!*`,
    '',
    'Os cupons e as ofertas começam à *meia-noite* 🕛 e costumam esgotar bem rápido. Depois que acabam, o preço não volta, então vale ficar de olho!',
    '',
    'Vou mandar aqui no grupo todas as ofertas e cupons que valerem a pena 💕',
  ].join('\n');
  await enviar(grupoId, texto);
  console.log(`📅 Aviso de ${d}/${m} enviado para os rascunhos.`);
}

// ---------- início ----------
const args = process.argv.slice(2);

if (args.includes('--testar-shopee')) {
  // Testa a busca (e o Claude, se configurado) sem mandar nada no WhatsApp
  const itens = await prepararMensagens(lerConfig());
  console.log(`\n${itens.length} rascunhos:\n`);
  itens.forEach((i) => console.log(i.mensagem + '\n\n----------\n'));
  process.exit(0);
}

if (args.includes('--importar')) {
  // Importa o arquivo "Exportar conversa" do grupo oficial (só posts de oferta, com R$)
  const arq = args[args.indexOf('--importar') + 1] || 'historico.txt';
  if (!fs.existsSync(arq)) {
    console.log(`❌ Não achei o arquivo "${arq}" na pasta do robô. Veja o guia (Importar o histórico).`);
    process.exit(1);
  }
  const posts = lerExportacao(fs.readFileSync(arq, 'utf8'));
  let n = 0;
  for (const p of posts) {
    if (!/R\$/.test(p.texto) || p.texto.length < 150) continue;
    if (guardar({ chat: CHAT_IMPORTADO, id: p.id, ts: p.ts, texto: p.texto })) n++;
  }
  salvarAgora();
  console.log(`📚 Importei ${n} posts de oferta (de ${posts.length} mensagens). Memória do grupo oficial: ${totalDoGrupo([CHAT_IMPORTADO])}.`);
  console.log('Pode apagar o arquivo de histórico se quiser: ele já está guardado na memória.');
  process.exit(0);
}

// Token do Claude: limpa caracteres invisíveis que o teclado às vezes cola junto
if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
  const bruto = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const limpo = bruto.replace(/[^A-Za-z0-9_-]/g, '');
  process.env.CLAUDE_CODE_OAUTH_TOKEN = limpo;
  console.log(`🔑 Token do Claude: ${limpo.slice(0, 13)}...${limpo.slice(-4)} (${limpo.length} caracteres${bruto.length !== limpo.length ? `, removi ${bruto.length - limpo.length} caractere(s) estranho(s)` : ''})`);
}
// Linha "ANTHROPIC_API_KEY=" vazia não pode atrapalhar o login do Claude Code
if (!process.env.ANTHROPIC_API_KEY) delete process.env.ANTHROPIC_API_KEY;

// Mostra a versão do robô (para conferir se o tablet atualizou)
try {
  const { execSync } = await import('node:child_process');
  const v = execSync('git log -1 --format="%h %cd" --date=format:"%d/%m %H:%M"', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  const wa = JSON.parse(fs.readFileSync('node_modules/@whiskeysockets/baileys/package.json', 'utf8')).version;
  console.log(`🔖 Versão do robô: ${v} | WhatsApp: ${wa}`);
} catch {}

// Guarda as mensagens dos grupos (inclusive o histórico que chega ao conectar)
aoGuardarMensagem(guardar);

if (args.includes('--religar')) {
  // Reconecta do zero por QR Code, pedindo o histórico antigo dos grupos
  fs.rmSync('sessao-whatsapp', { recursive: true, force: true });
  process.env.MODO_QR = '1';
}

await conectar();
idsOficiais = [CHAT_IMPORTADO, ...(await idsDosGrupos(lerConfig().gruposLeitura || []).catch(() => []))];
console.log(`📚 Memória do grupo oficial: ${totalDoGrupo(idsOficiais)} mensagens guardadas.`);

if (args.includes('--religar')) {
  console.log('\n⏳ Recebendo o histórico dos grupos... espere uns 3 minutos, sem mexer.');
  await new Promise((r) => setTimeout(r, 180000));
  console.log(`\n📚 Pronto! Memória do grupo oficial: ${totalDoGrupo(idsOficiais)} mensagens.`);
  console.log('Agora saia (exit) e ligue o robô de novo com ./robo.sh');
  setTimeout(() => process.exit(0), 3000);
  await new Promise(() => {});
}

if (args.includes('--agora')) {
  await rodada();
  console.log('Pronto! (modo teste, encerrando)');
  setTimeout(() => process.exit(0), 3000);
} else {
  const config = lerConfig();
  agendarRodadas();
  cron.schedule('0 20 * * *', () => avisoDataDupla().catch((e) => console.log('Erro:', e.message)), { timezone: FUSO });

  // Fica "ouvindo" o grupo de rascunhos: link colado lá vira rascunho pronto
  const grupoId = await acharGrupo(config.grupoRascunhos, config.gruposProibidos);
  if (grupoId) {
    aoReceberMensagem((chatId, texto, msg) => (chatId === grupoId ? tratarLinks(grupoId, texto, msg) : null), grupoId);
    console.log('👂 Ouvindo o grupo: cole um link da Shopee ou escreva o que precisa (ex.: "ofertas", "ganhos").');
  }
  const pix = prepararPix(config);
  console.log(pix.pct ? `💠 Preço no Pix: ${pix.pct}% mais barato que o cartão (config.json).`
    : '💠 Preço no Pix: responda o rascunho com "pix 89,14" para colocar o valor do Pix.');
  console.log(`🤖 Robô ligado! Rascunhos às ${config.horarios.join(', ')} (horário de Brasília) no grupo "${config.grupoRascunhos}".`);
}
