import { test } from 'node:test';
import assert from 'node:assert/strict';
import { referenciaDe, aceitarCom, decidirPreco, trocarPrecosNoTexto } from '../src/precos.js';

const unico = (preco) => ({ precoFinal: preco, faixaPreco: null });
const variado = (min, max, postado = 0) => ({ precoFinal: min, faixaPreco: { min, max }, precoPostado: postado });
const pagina = (vistos, extra = {}) => ({ vistos, ...extra });

test('referência: preço único usa o cartão da Shopee', () => {
  const r = referenciaDe(unico(100));
  assert.equal(r.valor, 100);
  assert.equal(aceitarCom(r)(65), true);
  assert.equal(aceitarCom(r)(64.9), false);
  assert.equal(aceitarCom(r)(105), true);
  assert.equal(aceitarCom(r)(106), false);
});

test('referência: várias opções usa o preço que ela postou; sem isso, nenhuma', () => {
  assert.equal(referenciaDe(variado(50, 300, 90)).valor, 90);
  assert.equal(referenciaDe(variado(50, 300)), null);
  assert.equal(aceitarCom(null), null);
});

test('preço único: Pix perto do cartão é aceito', () => {
  const d = decidirPreco(unico(100.9), pagina([{ pix: 89.14, cartao: 100.9 }]));
  assert.equal(d.pix, 89.14);
  assert.equal(d.cartao, 100.9);
});

test('mini: Pix muito abaixo do cartão é recusado', () => {
  const d = decidirPreco(unico(69.9), pagina([{ pix: 20, cartao: 0 }]));
  assert.equal(d.pix, 0);
  assert.equal(d.cartao, 0);
  assert.match(d.motivo, /mini\/kit/);
});

test('kit: Pix acima do cartão é recusado', () => {
  const d = decidirPreco(unico(69.9), pagina([{ pix: 250, cartao: 270 }]));
  assert.equal(d.pix, 0);
});

test('mini e depois o tamanho certo: escolhe o que faz sentido', () => {
  const d = decidirPreco(unico(69.9), pagina([{ pix: 20 }, { pix: 62.9, cartao: 69.9 }]));
  assert.equal(d.pix, 62.9);
  assert.equal(d.cartao, 69.9);
});

test('cartão da página absurdo é trocado pelo da Shopee', () => {
  const d = decidirPreco(unico(100), pagina([{ pix: 90, cartao: 500 }]));
  assert.equal(d.pix, 90);
  assert.equal(d.cartao, 100);
});

test('faixa na página com referência: pega a ponta que faz sentido', () => {
  const d = decidirPreco(variado(52.9, 354.55, 85), pagina([{ faixaPix: { min: 52.9, max: 354.55 }, faixaCartao: { min: 56, max: 380 } }]));
  assert.equal(d.pix, 52.9);
  const d2 = decidirPreco(variado(52.9, 354.55, 300), pagina([{ faixaPix: { min: 52.9, max: 354.55 } }]));
  assert.equal(d2.pix, 354.55);
});

test('faixa sem referência: menor da faixa, marcada como faixa', () => {
  const d = decidirPreco(variado(52.9, 354.55), pagina([], { faixa: true, faixaPix: { min: 52.9, max: 354.55 }, faixaCartao: { min: 56, max: 380 } }));
  assert.equal(d.pix, 52.9);
  assert.equal(d.cartao, 56);
  assert.ok(d.faixaPix);
});

test('sem referência e preço único na página: usa a página', () => {
  const d = decidirPreco(variado(50, 300), pagina([{ pix: 79.94 }], { pix: 79.94 }));
  assert.equal(d.pix, 79.94);
});

test('página não abriu: nada', () => {
  const d = decidirPreco(unico(100), null);
  assert.equal(d.pix, 0);
  assert.equal(d.cartao, 0);
  assert.match(d.motivo, /não abriu/);
});

test('página só com cartão: usa se bater com a Shopee', () => {
  assert.equal(decidirPreco(unico(47.9), pagina([], { cartao: 47.9 })).cartao, 47.9);
  assert.equal(decidirPreco(unico(47.9), pagina([], { cartao: 20 })).cartao, 0);
});

test('página sem preço nenhum', () => {
  const d = decidirPreco(unico(47.9), pagina([]));
  assert.equal(d.pix, 0);
  assert.equal(d.cartao, 0);
});

const RASCUNHO = '*Chamada*😍\n\n💜 *Produto*\n\n💰 *Por: R$ 100,90* 🔥\n✈️ *Impostos calculados no carrinho*\n\n🛒 *Link:* x';
const DOIS = '💜 *P*\n\n💰 *Por: R$ 93,84 no Pix* 🔥\n💳 *R$ 100,90 no cartão*\n✈️ *Impostos*';

test('trocar preços: coloca Pix e cartão', () => {
  const n = trocarPrecosNoTexto(RASCUNHO, 89.14, 100.9);
  assert.match(n.texto, /💰 \*Por: R\$ 89,14 no Pix\* 🔥\n💳 \*R\$ 100,90 no cartão\*\n✈️/);
  assert.equal((n.texto.match(/💰/g) || []).length, 1);
});

test('trocar preços: cartão 0 mantém o do rascunho; troca dupla vira dupla', () => {
  const n = trocarPrecosNoTexto(DOIS, 89.14, 0);
  assert.match(n.texto, /R\$ 89,14 no Pix/);
  assert.match(n.texto, /R\$ 100,90 no cartão/);
  assert.equal((n.texto.match(/💳/g) || []).length, 1);
});

test('trocar preços: Pix igual/maior que cartão vira preço único', () => {
  const n = trocarPrecosNoTexto(DOIS, 0, 77.5);
  assert.match(n.texto, /💰 \*Por: R\$ 77,50\* 🔥\n✈️/);
  assert.doesNotMatch(n.texto, /💳/);
  const n2 = trocarPrecosNoTexto(RASCUNHO, 120, 100);
  assert.doesNotMatch(n2.texto, /Pix/);
});

test('trocar preços: texto sem 💰 devolve null', () => {
  assert.equal(trocarPrecosNoTexto('sem preço', 1, 2), null);
});

// ---- Regressões da revisão ----
test('opções + referência: ponta da faixa não conta como preço confirmado', () => {
  const d = decidirPreco(variado(52.9, 354.55, 85), pagina([{ faixaPix: { min: 52.9, max: 354.55 } }]));
  assert.equal(d.pix, 52.9);
  assert.ok(d.faixaPix, 'tem que vir marcada para a rodada automática pular');
});

test('opções + referência: opção escolhida na página é confirmada', () => {
  const d = decidirPreco(variado(52.9, 354.55, 85), pagina([{ faixaPix: { min: 52.9, max: 354.55 } }, { pix: 79.94, cartao: 85.9 }]));
  assert.deepEqual([d.pix, d.cartao, !!d.faixaPix], [79.94, 85.9, false]);
});

test('opções sem cartão na página: não inventa cartão a partir do post antigo', () => {
  const d = decidirPreco(variado(50, 300, 120), pagina([{ pix: 100 }]));
  assert.equal(d.pix, 100);
  assert.equal(d.cartao, 100);
});

test('sem referência: Pix fora das opções da Shopee é recusado', () => {
  const d = decidirPreco(variado(50, 90), pagina([{ pix: 20 }], { pix: 20 }));
  assert.equal(d.pix, 0);
  const d2 = decidirPreco(variado(50, 90), pagina([{ pix: 79.94 }], { pix: 79.94 }));
  assert.deepEqual([d2.pix, d2.cartao], [79.94, 79.94]);
});
