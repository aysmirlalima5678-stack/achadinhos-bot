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

async function chromeResponde() {
  try {
    const r = await fetch(`${BASE}/json/version`, { signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch { return false; }
}

/** Liga o caminho até o Chrome. Devolve true se der para usar. */
export async function prepararChrome() {
  if (await chromeResponde()) return true;
  const v = await adb(['version']);
  if (!v.ok) { ultimoErro = 'o programa adb não está instalado no Ubuntu (apt install adb)'; return false; }
  await adb(['connect', '127.0.0.1:5555']);
  const dev = await adb(['devices']);
  if (!/127\.0\.0\.1:5555\tdevice\b/.test(dev.saida)) { ultimoErro = 'o adb não está conectado ao tablet (refaça o pareamento da depuração sem fio)'; return false; }
  await adb(['-s', '127.0.0.1:5555', 'forward', `tcp:${PORTA}`, 'localabstract:chrome_devtools_remote']);
  if (await chromeResponde()) return true;
  // Chrome fechado: abre
  await adb(['-s', '127.0.0.1:5555', 'shell', 'am', 'start', '-n', 'com.android.chrome/com.google.android.apps.chrome.Main']);
  for (let i = 0; i < 10 && !(await chromeResponde()); i++) await esperar(1500);
  if (await chromeResponde()) return true;
  ultimoErro = 'o Chrome não liberou o acesso (confira se a "Depuração USB" está ligada)';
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
    const r = await fetch(`${BASE}/json/new?${url}`, { method: 'PUT', signal: AbortSignal.timeout(8000) });
    aba = await r.json();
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
