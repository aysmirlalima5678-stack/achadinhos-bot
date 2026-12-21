// Abre páginas parecidas com as da Shopee num Chromium de verdade (pula se não tiver Chromium).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { precoNaPagina } from '../src/navegador.js';
import { decidirPreco, referenciaDe, aceitarCom } from '../src/precos.js';

const CHROMIUM = process.env.CHROMIUM || '/opt/pw-browsers/chromium';
const tem = fs.existsSync(CHROMIUM);
const PAGINAS = {
  '/overlay': `<body style="margin:0"><div id=foto style="position:fixed;inset:0;background:#ccc"><button aria-label="Fechar" onclick="foto.remove();conteudo.style.display='block'">X</button></div>
    <div id=conteudo style="display:none"><div style="height:2000px">foto</div><div id=preco></div></div>
    <script>addEventListener('scroll',()=>{if(scrollY>500)preco.innerHTML='R$79,94 no Pix -77%'})</script></body>`,
  '/opcoes': `<body><h1>Beauty Of Joseon Clear Rice Sun Cream Aqua Fresh 50ml</h1>
    <div id=p>R$52,90 - R$354,55 no Pix</div><div id=c>ou R$56,00 - R$380,00 sem cupom</div>
    <button onclick="p.innerText='R$52,90 no Pix';c.innerText='ou R$56,00 sem cupom'">Mini 10ml</button>
    <button onclick="p.innerText='R$79,94 no Pix';c.innerText='ou R$85,90 sem cupom'">50ml</button>
    <button onclick="p.innerText='R$354,55 no Pix';c.innerText='ou R$380,00 sem cupom'">Kit 5x 50ml</button>
    <button onclick="document.title='COMPROU'">Compre Agora</button></body>`,
  '/mini': `<body><div>R$20,00 no Pix</div><button>Mini 5ml</button></body>`,
  '/rolar': `<body><div style="height:3000px">fotos</div><div id=p></div>
    <script>new IntersectionObserver((e)=>{if(e[0].isIntersecting)p.innerText='R$89,14 no Pix com cupom >\\nou R$100,90 sem cupom'}).observe(p)</script></body>`,
  // Página sem opção do tamanho, com "Escolhas Populares" (cabeçalho e cartão que leva a OUTRO produto)
  '/Produto-i.1.111': `<body><h1>Relief Sun Aqua-Fresh 50ml com nome comprido demais para ser opção de tamanho</h1>
    <div>R$20,00 no Pix</div>
    <div onclick="location.href='/Outro-i.1.222'">Escolhas Populares</div>
    <a href="/Outro-i.1.222"><div>Sun Cream 50ml</div></a></body>`,
  '/Outro-i.1.222': `<body><div>R$62,90 no Pix</div><div>ou R$69,90</div></body>`,
  '/cupom': `<body><div>R$78,02 com cupom ></div><div>ou R$83,90</div></body>`,
  '/demora': `<body><div id=p>Carregando...</div><script>setTimeout(()=>p.innerText='R$89,14 no Pix com cupom\\nou R$100,90 sem cupom',3000)</script></body>`,
};

let servidor, chrome, base;
before(async () => {
  if (!tem) return;
  servidor = http.createServer((req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(`<html>${PAGINAS[req.url] || 'nada'}</html>`); });
  await new Promise((r) => servidor.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${servidor.address().port}`;
  chrome = spawn(CHROMIUM, ['--headless', '--no-sandbox', '--remote-debugging-port=9222', "--remote-allow-origins=*", `--user-data-dir=${fs.mkdtempSync('/tmp/chr-')}`, 'about:blank'], { stdio: 'ignore' });
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch('http://127.0.0.1:9222/json/version')).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
});
after(() => { chrome?.kill(); servidor?.close(); });

const opc = { skip: !tem && 'Chromium não instalado', timeout: 60000 };

test('foto grande na frente: fecha, rola e acha o Pix', opc, async () => {
  const r = await precoNaPagina(`${base}/overlay`);
  assert.equal(r.pix, 79.94);
});

test('várias opções: toca no tamanho certo e nunca em comprar', opc, async () => {
  const produto = { productName: 'Clear Rice Sun Cream Aqua Fresh 50ml', precoFinal: 85.9, faixaPreco: null };
  const ref = referenciaDe(produto);
  const r = await precoNaPagina(`${base}/opcoes`, { tamanho: '50ml', aceitar: aceitarCom(ref) });
  assert.deepEqual([r.pix, r.cartao], [79.94, 85.9]);
  assert.deepEqual(decidirPreco(produto, r).pix, 79.94);
});

test('só mini na página: o Pix é recusado pela regra do cartão', opc, async () => {
  const produto = { precoFinal: 69.9, faixaPreco: null };
  const r = await precoNaPagina(`${base}/mini`, { tamanho: '70ml', aceitar: aceitarCom(referenciaDe(produto)), espera: 15000 });
  assert.equal(r.pix, 20);
  assert.equal(decidirPreco(produto, r).pix, 0);
});

test('preço só aparece rolando a página', opc, async () => {
  const r = await precoNaPagina(`${base}/rolar`);
  assert.deepEqual([r.pix, r.cartao], [89.14, 100.9]);
});

test('"com cupom" e "ou R$"', opc, async () => {
  const r = await precoNaPagina(`${base}/cupom`);
  assert.deepEqual([r.pix, r.cartao], [78.02, 83.9]);
});

test('página que demora para carregar', opc, async () => {
  const r = await precoNaPagina(`${base}/demora`);
  assert.deepEqual([r.pix, r.cartao], [89.14, 100.9]);
});

test('nunca toca em produto recomendado nem sai da página do produto', opc, async () => {
  const produto = { itemId: '111', precoFinal: 69.9, faixaPreco: null };
  const r = await precoNaPagina(`${base}/Produto-i.1.111`, { tamanho: '50ml', aceitar: aceitarCom(referenciaDe(produto)), itemId: '111', espera: 18000 });
  assert.ok(r, 'leu a página');
  assert.equal(r.urlFinal.includes('-i.1.111'), true, `saiu para ${r.urlFinal}`);
  assert.equal(decidirPreco(produto, r).pix, 0, 'o Pix do outro produto não pode ser usado');
});

test('página de outro produto (número diferente do esperado): não usa nada', opc, async () => {
  const produto = { itemId: '111', precoFinal: 69.9, faixaPreco: null };
  const r = await precoNaPagina(`${base}/Outro-i.1.222`, { aceitar: aceitarCom(referenciaDe(produto)), itemId: '111', espera: 8000 });
  assert.equal(decidirPreco(produto, r).pix, 0);
});

test('fecha as abas que abriu', opc, async () => {
  const abas = (await (await fetch('http://127.0.0.1:9222/json/list')).json()).filter((t) => t.type === 'page' && t.url.startsWith(base));
  assert.equal(abas.length, 0);
});
