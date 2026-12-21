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
  const aberto = new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('não conectou na aba')); });
  const chamar = (method, params = {}) => new Promise((res) => { const n = ++id; pendentes.set(n, res); ws.send(JSON.stringify({ id: n, method, params })); });
  return { aberto, chamar, fechar: () => { try { ws.close(); } catch {} } };
}

const numero = (t) => Number(String(t).replace(/\./g, '').replace(',', '.'));

/** Lê os preços do texto da página do produto. */
export function lerPrecosDoTexto(texto) {
  const t = String(texto || '').replace(/\u00a0/g, ' ');
  const V = 'R\\$\\s*(\\d{1,3}(?:\\.\\d{3})*(?:,\\d{2})?)';
  const faixa = new RegExp(`${V}\\s*[-–]\\s*${V}`).test(t.slice(0, 3000));
  const pix = t.match(new RegExp(`${V}\\s*no\\s+Pix`, 'i'));
  const pixFaixa = new RegExp(`[-–]\\s*${V}\\s*no\\s+Pix`, 'i').test(t);
  const cartao = t.match(new RegExp(`ou\\s+${V}\\s+sem\\s+cupom`, 'i'));
  return {
    pix: pix && !pixFaixa ? numero(pix[1]) : 0,
    cartao: cartao ? numero(cartao[1]) : 0,
    faixa,
  };
}

/** Abre a página no Chrome do tablet e devolve { pix, cartao, faixa, texto } (ou null se não deu). */
export async function precoNaPagina(url, { espera = 25000 } = {}) {
  if (!url || !(await prepararChrome())) return null;
  let aba;
  try {
    let texto = '';
    for (const method of ['PUT', 'GET']) {
      const r = await fetch(`${BASE}/json/new?${encodeURI(url)}`, { method, signal: AbortSignal.timeout(8000) });
      texto = await r.text();
      try { aba = JSON.parse(texto); break; } catch { aba = { erro: texto }; }
    }
    if (!aba?.webSocketDebuggerUrl) throw new Error(`resposta sem aba: ${JSON.stringify(aba).slice(0, 150)}`);
  } catch (e) { ultimoErro = `não consegui abrir a aba (${e.message})`; return null; }
  const conversa = conversar(aba.webSocketDebuggerUrl);
  try {
    await conversa.aberto;
    const fim = Date.now() + espera;
    let texto = '';
    let precos = { pix: 0, cartao: 0, faixa: false };
    while (Date.now() < fim) {
      await esperar(2000);
      const r = await conversa.chamar('Runtime.evaluate', { expression: 'document.body ? document.body.innerText.slice(0, 6000) : ""', returnByValue: true });
      texto = r?.result?.result?.value || '';
      precos = lerPrecosDoTexto(texto);
      if (precos.pix || precos.cartao) break;
      if (precos.faixa && /no\s+Pix/i.test(texto)) break; // várias opções: não adianta esperar
    }
    return { ...precos, texto };
  } catch (e) {
    ultimoErro = e.message;
    return null;
  } finally {
    conversa.fechar();
    fetch(`${BASE}/json/close/${aba.id}`).catch(() => {});
  }
}
