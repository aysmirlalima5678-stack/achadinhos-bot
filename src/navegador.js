// Abre o link do produto no Chrome do próprio tablet (como uma pessoa) e lê os preços da página.
// Precisa: "Depuração USB" ligada nas Opções do desenvolvedor e o adb conectado (veja o GUIA-TABLET.md).
import { execFile } from 'node:child_process';

const PORTA = 9222;
const BASE = `http://127.0.0.1:${PORTA}`;
let ultimoErro = '';

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

function adb(args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile('adb', args, { timeout }, (err, stdout, stderr) => resolve({ ok: !err, saida: `${stdout || ''}${stderr || ''}`.trim(), erro: err }));
  });
}

let erroFetch = '';
async function chromeResponde() {
  try {
    const r = await fetch(`${BASE}/json/version`, { signal: AbortSignal.timeout(4000) });
    erroFetch = r.ok ? '' : `HTTP ${r.status}`;
    return r.ok;
  } catch (e) { erroFetch = e.cause?.code || e.message; return false; }
}

const DISPOSITIVO = ['-s', '127.0.0.1:5555'];

/** Nomes das "portas" de depuração abertas pelo Chrome (ex.: chrome_devtools_remote). */
async function portasDoChrome() {
  const r = await adb([...DISPOSITIVO, 'shell', 'cat', '/proc/net/unix']);
  const nomes = [...new Set([...r.saida.matchAll(/@([\w.]*devtools_remote[\w.]*)/g)].map((m) => m[1]))];
  nomes.sort((x, y) => (y === 'chrome_devtools_remote') - (x === 'chrome_devtools_remote'));
  return nomes;
}

async function encaminhar() {
  const nomes = await portasDoChrome();
  const tentar = nomes.length ? nomes : ['chrome_devtools_remote'];
  let saida = '';
  for (const nome of tentar) {
    const f = await adb([...DISPOSITIVO, 'forward', `tcp:${PORTA}`, `localabstract:${nome}`]);
    saida = f.saida;
    if (await chromeResponde()) { console.log(`   🌐 Chrome conectado (${nome}).`); return true; }
  }
  ultimoErro = `portas do Chrome: ${nomes.join(', ') || 'nenhuma'}; forward: ${saida || 'ok'}; resposta: ${erroFetch || 'nenhuma'}`;
  return false;
}

/** Liga o caminho até o Chrome. Devolve true se der para usar. */
export async function prepararChrome() {
  if (await chromeResponde()) return true;
  const v = await adb(['version']);
  if (!v.ok) { ultimoErro = 'o programa adb não está instalado no Ubuntu (apt install adb)'; return false; }
  await adb(['connect', '127.0.0.1:5555']);
  const dev = await adb(['devices']);
  if (!/127\.0\.0\.1:5555\s+device\b/.test(dev.saida)) {
    ultimoErro = `o adb não está conectado ao tablet (ligue a Depuração por Wi-Fi e refaça o "adb connect"). Aparelhos: ${dev.saida.replace(/\n/g, ' ').slice(0, 150)}`;
    return false;
  }
  if (await encaminhar()) return true;
  // Chrome fechado: abre e tenta de novo
  await adb([...DISPOSITIVO, 'shell', 'am', 'start', '-n', 'com.android.chrome/com.google.android.apps.chrome.Main']);
  for (let i = 0; i < 6; i++) { await esperar(2000); if (await encaminhar()) return true; }
  ultimoErro = `o Chrome não liberou o acesso (${ultimoErro})`;
  return false;
}

export const motivoChrome = () => ultimoErro;

function conversar(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pendentes = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pendentes.has(m.id)) { pendentes.get(m.id)(m); pendentes.delete(m.id); }
  };
  // Se a aba fechar/cair, ninguém fica esperando para sempre (senão a rodada trava)
  ws.onclose = () => { for (const res of pendentes.values()) res({ error: { message: 'aba fechada' } }); pendentes.clear(); };
  const aberto = Promise.race([
    new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('não conectou na aba')); }),
    esperar(15000).then(() => { throw new Error('a aba não respondeu'); }),
  ]);
  const chamar = (method, params = {}, limite = 15000) => new Promise((res) => {
    const n = ++id;
    const t = setTimeout(() => { pendentes.delete(n); res({ error: { message: `${method}: sem resposta` } }); }, limite);
    pendentes.set(n, (m) => { clearTimeout(t); res(m); });
    try { ws.send(JSON.stringify({ id: n, method, params })); } catch (e) { clearTimeout(t); pendentes.delete(n); res({ error: { message: e.message } }); }
  });
  return { aberto, chamar, fechar: () => { try { ws.close(); } catch {} } };
}

const numero = (t) => Number(String(t).replace(/\./g, '').replace(',', '.'));

/** Lê os preços do texto da página do produto. */
// Começo das seções de OUTROS produtos (recomendados, mais da loja...): o preço delas nunca é o do produto
const OUTROS_PRODUTOS = /escolhas\s+populares|voc[eê]\s+tamb[eé]m\s+pode\s+gostar|produtos?\s+(?:semelhantes|similares|relacionados|recomendados)|recomendados?\s+para\s+voc[eê]|mais\s+(?:produtos\s+)?d[ae]s?s?t?a\s+loja|do\s+mesmo\s+vendedor|outros\s+produtos|quem\s+viu\s+(?:este|esse)|you\s+may\s+also\s+like|similar\s+products|from\s+the\s+same\s+shop|top\s+picks/i;
const SEPARADOR = '\n\u2063\n'; // separa o texto visível do texto escondido (veja LER_TEXTO)

/** Corta o trecho na seção de outros produtos (só depois do primeiro preço, para não cortar o produto). */
function soDoProduto(trecho) {
  const primeiroPreco = trecho.search(/R\$/);
  if (primeiroPreco < 0) return trecho;
  const resto = trecho.slice(primeiroPreco);
  const i = resto.search(OUTROS_PRODUTOS);
  return i < 0 ? trecho : trecho.slice(0, primeiroPreco + i);
}

export function lerPrecosDoTexto(texto) {
  const t = String(texto || '').replace(/\u00a0/g, ' ').split(SEPARADOR).map(soDoProduto).join('\n')
    // Preço do ShopeeVIP ("Este item sai por R$62,50 com o ShopeeVIP") não é o preço de todo mundo
    .replace(/R\$\s*\d[\d.]*(?:,\d{1,2})?(?=[^$\n]{0,40}shopee\s*vip)/gi, '');
  const V = 'R\\$\\s*(\\d{1,3}(?:\\.\\d{3})*(?:,\\d{2})?)';
  const FX = `${V}\\s*[-–]\\s*${V}`;
  // Preço com desconto: "R$89,14 no Pix com cupom" ou "R$78,02 com cupom" (às vezes só pelo cupom, sem dizer Pix)
  const DESC = '(?:no\\s+Pix|com\\s+cupom)';
  const fp = t.match(new RegExp(`${FX}\\s*${DESC}`, 'i'));
  const pix = fp ? null : t.match(new RegExp(`${V}\\s*${DESC}`, 'i'));
  // Preço normal (cartão): "ou R$100,90 sem cupom ..." ou só "ou R$83,90"
  // "ou" como palavra (não o fim de "economizou", "ganhou"...)
  const OU = '(?<![A-Za-zÀ-ÿ])ou';
  const fc = t.match(new RegExp(`${OU}\\s+${FX}`, 'i'));
  const cartao = fc ? null : t.match(new RegExp(`${OU}\\s+${V}(?![\\d,])`, 'i'));
  // Sem Pix/cupom: preço em destaque seguido do preço riscado e do desconto ("R$47,90 R$92,00 -48%")
  const destaque = !pix && !fp && !cartao && !fc ? t.match(new RegExp(`${V}\\s*${V}\\s*-\\s*\\d{1,2}\\s*%`)) : null;
  const faixa = !!fp || !!fc || new RegExp(FX).test(t.slice(0, 3000));
  return {
    pix: pix ? numero(pix[1]) : 0,
    cartao: cartao ? numero(cartao[1]) : destaque ? numero(destaque[1]) : 0,
    faixa,
    faixaPix: fp ? { min: numero(fp[1]), max: numero(fp[2]) } : null,
    faixaCartao: fc ? { min: numero(fc[1]), max: numero(fc[2]) } : null,
  };
}

async function listaDeAbas() {
  const r = await fetch(`${BASE}/json/list`, { signal: AbortSignal.timeout(5000) });
  return (await r.json()).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
}

/**
 * Jeito principal: pede ao Android para abrir o link no Chrome, NA FRENTE da tela (como uma pessoa tocando no link).
 * Usa sempre a mesma aba do robô (para não acumular abas).
 */
async function abrirPelaTela(url) {
  const antes = new Map((await listaDeAbas()).map((t) => [t.id, t.url]));
  const r = await adb([...DISPOSITIVO, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', `'${url.replace(/'/g, '')}'`,
    '-n', 'com.android.chrome/com.google.android.apps.chrome.Main', '-e', 'com.android.browser.application_id', 'achadinhos-robo']);
  if (!r.ok || /Error/i.test(r.saida)) throw new Error(`am start: ${r.saida.slice(0, 120)}`);
  for (let i = 0; i < 20; i++) {
    await esperar(1000);
    const abas = await listaDeAbas();
    const nova = abas.find((t) => !antes.has(t.id) && t.url && t.url !== 'about:blank')
      || abas.find((t) => antes.has(t.id) && antes.get(t.id) !== t.url && /shopee|^http/i.test(t.url));
    if (nova) return { ws: nova.webSocketDebuggerUrl, id: nova.id, criada: true, navegar: false };
  }
  throw new Error('o Chrome não mostrou a aba do link');
}

/** Consegue uma aba já indo para o link. Tenta 4 jeitos (o Chrome do Android não aceita todos). */
async function abrirAba(url) {
  const erros = [];
  try { return await abrirPelaTela(url); } catch (e) { erros.push(`0: ${e.message}`); }
  // 1) Pedido direto de aba nova
  try {
    const r = await fetch(`${BASE}/json/new?${encodeURI(url)}`, { method: 'PUT', signal: AbortSignal.timeout(8000) });
    const texto = await r.text();
    try {
      const aba = JSON.parse(texto);
      if (aba.webSocketDebuggerUrl) return { ws: aba.webSocketDebuggerUrl, id: aba.id, criada: true, navegar: false };
    } catch { erros.push(`1: ${texto.slice(0, 80)}`); }
  } catch (e) { erros.push(`1: ${e.message}`); }
  // 2) Pelo controle geral do navegador
  try {
    const v = await (await fetch(`${BASE}/json/version`, { signal: AbortSignal.timeout(5000) })).json();
    if (v.webSocketDebuggerUrl) {
      const c = conversar(v.webSocketDebuggerUrl);
      try {
        await c.aberto;
        const r = await c.chamar('Target.createTarget', { url });
        const id = r?.result?.targetId;
        if (!id) throw new Error(r?.error?.message || 'sem resposta');
        for (let i = 0; i < 10; i++) {
          const aba = (await listaDeAbas()).find((t) => t.id === id);
          if (aba) return { ws: aba.webSocketDebuggerUrl, id, criada: true, navegar: false };
          await esperar(500);
        }
        throw new Error('aba criada não apareceu');
      } finally { c.fechar(); }
    } else erros.push('2: sem controle geral');
  } catch (e) { erros.push(`2: ${e.message}`); }
  // 3) Usa uma aba que já está aberta e manda ela ir para o link
  try {
    const abas = await listaDeAbas();
    if (abas.length) return { ws: abas[0].webSocketDebuggerUrl, id: abas[0].id, criada: false, navegar: true };
    erros.push('3: nenhuma aba aberta no Chrome');
  } catch (e) { erros.push(`3: ${e.message}`); }
  throw new Error(erros.join(' | '));
}

async function fecharAba(id) {
  for (const method of ['GET', 'PUT']) {
    try {
      const r = await fetch(`${BASE}/json/close/${id}`, { method, signal: AbortSignal.timeout(5000) });
      if (!/unsafe/i.test(await r.text())) return;
    } catch { return; }
  }
}

// Lê o texto visível; se não tiver preço, lê também o texto escondido atrás de fotos/janelas
const LER_TEXTO = `function () {
  let t = document.body.innerText || '';
  if (!/no\\s+Pix|com\\s+cupom|sem\\s+cupom/i.test(t)) {
    const partes = [];
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, { acceptNode: (n) => /^(SCRIPT|STYLE|NOSCRIPT)$/.test(n.parentNode && n.parentNode.nodeName) ? 2 : 1 });
    while (w.nextNode() && partes.length < 4000) { const v = w.currentNode.nodeValue.trim(); if (v) partes.push(v); }
    t = t + '\\n\\u2063\\n' + partes.join(' ');
  }
  return t.slice(0, 12000);
}`;

// Tenta escolher a opção do tamanho do produto (ex.: "50ml"), nunca mini/kit, nunca botão de comprar
const ESCOLHER_OPCAO = `function (tamanho) {
  const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const proibido = /compr|carrinho|adicionar|pagar|finalizar|chat|seguir|loja|frete|envio|parcel|cupo/i;
  // Nunca toca em link (cartão de outro produto, loja...): só nas opções do próprio produto
  const todos = [...document.querySelectorAll('button, [role=button], div, span, label')].filter((e) => vis(e) && e.childElementCount <= 3 && !e.closest('a[href]'));
  const txt = (e) => (e.innerText || '').trim();
  if (tamanho) {
    const alvo = tamanho.toLowerCase().replace(/\\s/g, '');
    const op = todos.find((e) => { const t = txt(e); return t.length >= 2 && t.length <= 40 && t.toLowerCase().replace(/\\s/g, '').includes(alvo)
      && !/mini|kit|combo|amostra|sample|\\bx\\s?\\d|\\d\\s?x\\b|unid/i.test(t) && !proibido.test(t); });
    if (op) { op.click(); return 'opcao: ' + txt(op); }
  }
  const abrir = todos.find((e) => /^(selecione|selecionar|varia[cç][aã]o|op[cç][oõ]es|escolha)(?![a-zà-ú])/i.test(txt(e)) && txt(e).length < 60 && !proibido.test(txt(e)));
  if (abrir) { abrir.click(); return 'abri: ' + txt(abrir); }
  return '';
}`;

// Fecha foto grande / janela na frente (botão de fechar) e rola a página para baixo
const FECHAR_E_ROLAR = `function (volta) {
  const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const fechar = [...document.querySelectorAll('button, [role=button], div, span, svg, i')].filter((e) => {
    const rot = ((e.getAttribute('aria-label') || '') + ' ' + (e.className && e.className.baseVal !== undefined ? e.className.baseVal : e.className || '') + ' ' + (e.textContent || '').trim().slice(0, 3)).toLowerCase();
    return vis(e) && !e.closest('a[href]') && !/compr|carrinho|adicionar|pagar/i.test((e.textContent || '').slice(0, 60))
      && (/\\bclose|fechar|dismiss/.test(rot) || /^[×✕x]$/.test((e.textContent || '').trim()));
  });
  if (fechar.length) fechar[0].click();
  if (volta >= 3) window.scrollBy(0, Math.round(window.innerHeight * 0.6));
}`;

/** Abre a página no Chrome do tablet e devolve { pix, cartao, faixa, texto } (ou null se não deu). */
/** Número do produto num endereço da Shopee (…-i.LOJA.ITEM ou /product/LOJA/ITEM). */
export function itemDaUrl(h) {
  const m = String(h || '').match(/-i\.\d+\.(\d+)|\/product\/\d+\/(\d+)/);
  return m ? m[1] || m[2] : '';
}

export async function precoNaPagina(url, { espera = 35000, tamanho = '', aceitar = null, itemId = '' } = {}) {
  if (!url || !(await prepararChrome())) return null;
  let aba;
  try { aba = await abrirAba(url); }
  catch (e) { ultimoErro = `não consegui abrir a aba (${e.message})`; return null; }
  const conversa = conversar(aba.ws);
  try {
    await conversa.aberto;
    // Marca a página atual: o texto só vale depois que a página nova carregar (sem a marca)
    await conversa.chamar('Runtime.evaluate', { expression: 'window.__robo = 1' });
    if (aba.navegar) await conversa.chamar('Page.navigate', { url });
    const fim = Date.now() + espera;
    let texto = '';
    let precos = { pix: 0, cartao: 0, faixa: false };
    let volta = 0;
    let itemVisto = '';
    const vistos = []; // todos os preços que apareceram (para escolher o mais perto do esperado)
    while (Date.now() < fim) {
      await esperar(2000);
      volta++;
      const r = await conversa.chamar('Runtime.evaluate', {
        expression: `JSON.stringify([location.href, (${aba.navegar} && window.__robo) || !document.body ? "" : (${LER_TEXTO})()])`, returnByValue: true });
      let href = '';
      try { [href, texto] = JSON.parse(r?.result?.result?.value || '["",""]'); } catch { texto = ''; }
      // A página é de OUTRO produto (tocou num recomendado, redirecionou...): nada daqui vale
      const item = itemDaUrl(href);
      if (item) {
        itemVisto ||= item;
        if ((itemId && item !== String(itemId)) || item !== itemVisto) {
          ultimoErro = `a página mudou para outro produto (${item})`;
          precos = { pix: 0, cartao: 0, faixa: false };
          texto = '';
          break;
        }
      }
      precos = lerPrecosDoTexto(texto);
      if (precos.pix || precos.faixaPix) vistos.push({ pix: precos.pix, cartao: precos.cartao, faixaPix: precos.faixaPix, faixaCartao: precos.faixaCartao });
      // Preço único: aceita se estiver perto do esperado (senão pode ser mini/kit: tenta outra opção)
      if (precos.pix && (!aceitar || aceitar(precos.pix))) break;
      if (!precos.pix && precos.cartao && !precos.faixa) break;
      if (precos.pix && aceitar && volta >= 2) {
        const r3 = await conversa.chamar('Runtime.evaluate', { expression: `(${ESCOLHER_OPCAO})(${JSON.stringify(tamanho)})`, returnByValue: true }).catch(() => null);
        if (r3?.result?.result?.value) console.log(`   👆 ${r3.result.result.value} (Pix ${precos.pix} fora do esperado)`);
        if (volta >= 7) break;
        continue;
      }
      // Várias opções: tenta escolher a do tamanho certo (como uma pessoa); depois de ~14s aceita a faixa
      if (precos.faixa && volta >= 7 && precos.faixaPix) break;
      if (precos.faixa && volta >= 2) {
        const r2 = await conversa.chamar('Runtime.evaluate', { expression: `(${ESCOLHER_OPCAO})(${JSON.stringify(tamanho)})`, returnByValue: true }).catch(() => null);
        const feito = r2?.result?.result?.value;
        if (feito) { console.log(`   👆 ${feito}`); continue; }
      }
      // Como uma pessoa: fecha foto/janela que estiver na frente e rola a página para baixo
      if (volta >= 2 && texto) {
        await conversa.chamar('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
        await conversa.chamar('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
        await conversa.chamar('Runtime.evaluate', { expression: `(${FECHAR_E_ROLAR})(${volta})` }).catch(() => {});
      }
    }
    const h = await conversa.chamar('Runtime.evaluate', { expression: 'location.href', returnByValue: true }).catch(() => null);
    return { ...precos, texto, vistos, urlFinal: h?.result?.result?.value || '' };
  } catch (e) {
    ultimoErro = e.message;
    return null;
  } finally {
    // Terminou de olhar: fecha a aba
    if (aba.criada) {
      const r = await Promise.race([conversa.chamar('Page.close').catch(() => null), esperar(3000).then(() => null)]);
      if (!r || r.error) await fecharAba(aba.id);
    }
    conversa.fechar();
  }
}
